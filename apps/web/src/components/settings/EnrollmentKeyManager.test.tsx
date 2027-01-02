import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const AUTH = vi.hoisted(() => ({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(AUTH), { getState: () => AUTH }),
}));
// The phone cards draw every row a second time; here the table is enough.
vi.mock('../shared/ResponsiveTable', async (original) => ({
  ...(await original<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: unknown }) => table,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const state: Record<string, unknown> = {
    currentOrgId: 'org-1',
    currentSiteId: null,
    sites: [],
    organizations: [],
    isLoading: false,
  };
  const useOrgStore = Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), { getState: () => state });
  return { useOrgStore };
});
// Pass-through runAction so the request fn (and thus fetchWithAuth) actually runs.
vi.mock('../../lib/runAction', () => ({
  ActionError: class ActionError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  runAction: async (o: {
    request: () => Promise<Response>;
    parseSuccess?: (d: unknown) => unknown;
  }) => {
    const r = await o.request();
    const data = await r.json().catch(() => null);
    return o.parseSuccess ? o.parseSuccess(data) : data;
  },
}));

import EnrollmentKeyManager from './EnrollmentKeyManager';
// The store is mocked above; importing it here yields the mock so tests can seed
// currentOrgId / sites / organizations before rendering.
import { useOrgStore } from '../../stores/orgStore';

const orgState = () => (useOrgStore as unknown as { getState: () => Record<string, unknown> }).getState();

function seedOrgState(partial: Record<string, unknown>) {
  Object.assign(orgState(), partial);
}

interface StoreSite {
  id: string;
  orgId: string;
  name: string;
  address?: string;
  deviceCount: number;
  createdAt: string;
}

function makeSite(overrides: Partial<StoreSite> = {}): StoreSite {
  return { id: 'site-a', orgId: 'org-1', name: 'Site A', deviceCount: 0, createdAt: new Date().toISOString(), ...overrides };
}

function makeOrg(id: string, name: string) {
  return { id, partnerId: 'p-1', name, status: 'active' as const, createdAt: new Date().toISOString() };
}

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as unknown as Response;
}

interface Row {
  id: string;
  orgId: string;
  siteId: string | null;
  siteName?: string | null;
  name: string;
  shortCode?: string | null;
  hasShortLink?: boolean;
  usageCount: number;
  maxUsage: number | null;
  expiresAt: string | null;
  createdBy: string | null;
  createdAt: string;
  installerTokens?: {
    consumed: number;
    max: number;
    liveConsumed?: number;
    liveMax?: number;
  } | null;
}

const PAST = new Date(Date.now() - 86_400_000).toISOString();
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'k-1',
    orgId: 'org-1',
    siteId: null,
    name: 'Prod key',
    shortCode: 'ABC123XYZ0',
    usageCount: 0,
    maxUsage: null,
    expiresAt: FUTURE,
    createdBy: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/** Route all fetches; returns the recorded call list (with parsed body) for assertions. */
function routeFetch(list: Row[], sites: StoreSite[] = []) {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  fetchWithAuth.mockImplementation((rawUrl: unknown, opts?: { method?: string; body?: string }) => {
    const url = String(rawUrl ?? '');
    const method = opts?.method ?? 'GET';
    let body: Record<string, unknown> | undefined;
    if (typeof opts?.body === 'string') {
      try { body = JSON.parse(opts.body); } catch { /* non-JSON body */ }
    }
    calls.push({ url, method, body });
    if (url.startsWith('/enrollment-keys/purge-expired') && method === 'GET') {
      return Promise.resolve(jsonRes({ total: 2, expiredBefore: PAST, organizations: [{ orgId: 'org-1', name: 'Org One', count: 2 }] }));
    }
    if (url.startsWith('/enrollment-keys/purge-expired') && method === 'POST') {
      return Promise.resolve(jsonRes({ success: true, deletedCount: 2 }));
    }
    // Create: exact path (the list GET carries a `?...` query, so it won't match).
    if (url === '/enrollment-keys' && method === 'POST') {
      return Promise.resolve(jsonRes({ key: 'NEWKEY-123' }));
    }
    if (url.startsWith('/enrollment-keys?')) {
      return Promise.resolve(
        jsonRes({ data: list, pagination: { page: 1, limit: 50, total: list.length } }),
      );
    }
    // The create form always fetches its site list for the selected org (the
    // org switcher no longer preloads a shared site cache).
    if (url.startsWith('/orgs/sites?')) {
      return Promise.resolve(jsonRes({ data: sites }));
    }
    return Promise.resolve(jsonRes({ data: [], pagination: { page: 1, limit: 50, total: 0 } }));
  });
  return calls;
}

beforeEach(() => {
  window.location.hash = '';
  fetchWithAuth.mockReset();
  // Reset the store mock to the default single-org shape between tests.
  seedOrgState({ currentOrgId: 'org-1', currentSiteId: null, sites: [], organizations: [], isLoading: false, enrollmentDefaults: null });
});

describe('EnrollmentKeyManager — short code column', () => {
  it('renders the short code in the row and no legacy "Hidden" text', async () => {
    routeFetch([makeRow({ shortCode: 'ABC123XYZ0' })]);
    render(<EnrollmentKeyManager />);
    expect(await screen.findByText('ABC123XYZ0')).toBeTruthy();
    expect(screen.getByText('Short code')).toBeTruthy();
    expect(screen.queryByText('Hidden')).toBeNull();
  });

  it('renders a dash when short code is absent', async () => {
    // Named site, so the only dash on the row is the short-code cell's.
    routeFetch([makeRow({ shortCode: null, siteId: 's-1', siteName: 'HQ Office' })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText('Hidden')).toBeNull();
  });

  // A read-only-role viewer: the API redacts shortCode to null but still
  // reports hasShortLink so the UI can distinguish "no link was ever
  // created" (renders a dash) from "a link exists but you lack the
  // enrollment permission to see it" (renders an explanatory message, not a
  // dash — a dash would misleadingly suggest no link exists at all).
  it('renders a hidden-permission message when the API redacted an existing short link', async () => {
    routeFetch([makeRow({ shortCode: null, hasShortLink: true })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    expect(screen.getByText(/hidden.*enrollment permission/i)).toBeTruthy();
    expect(screen.queryByText('—', { selector: 'span' })).toBeNull();
  });
});

// #7217 — Add Device mints keys with identical names ("Add device installer
// (2026-09-27)"); the bound site is what tells them apart.
describe('EnrollmentKeyManager — site column (#7217)', () => {
  it('shows the site each key enrolls into', async () => {
    routeFetch([
      makeRow({ id: 'k-1', name: 'Add device installer', siteId: 's-1', siteName: 'HQ Office' }),
      makeRow({ id: 'k-2', name: 'Add device installer', siteId: 's-2', siteName: 'Branch Office' }),
    ]);
    render(<EnrollmentKeyManager />);

    expect(await screen.findByText('HQ Office')).toBeTruthy();
    expect(screen.getByText('Branch Office')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: /^Site/ })).toBeTruthy();
    expect(screen.getByTestId('key-site-k-1').textContent).toBe('HQ Office');
  });

  it('renders a dash for a key with no site', async () => {
    routeFetch([makeRow({ id: 'k-9', siteId: null, siteName: null, shortCode: 'ABC123XYZ0' })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    expect(screen.getByTestId('key-site-k-9').textContent).toBe('—');
  });
});

// #7217 (sweep paper cut #44) — a role without enrollment-key access used to
// see "Failed to fetch enrollment keys" and a Retry that can only 403 again.
describe('EnrollmentKeyManager — access denied (#7217)', () => {
  it('renders an access-denied state, not a retryable error, on 403', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'Forbidden' }, false, 403));
    render(<EnrollmentKeyManager />);

    expect(await screen.findByTestId('enrollment-keys-denied')).toBeTruthy();
    expect(screen.queryByText(/Failed to fetch enrollment keys/)).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('keeps the retryable error for other failures', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'boom' }, false, 500));
    render(<EnrollmentKeyManager />);

    expect(await screen.findByTestId('enrollment-keys-state-error')).toHaveTextContent('boom');
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
    expect(screen.queryByTestId('enrollment-keys-denied')).toBeNull();
  });
});

describe('EnrollmentKeyManager — hide expired toggle', () => {
  it('refetches with expired=false when toggled on', async () => {
    const calls = routeFetch([makeRow()]);
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');

    fireEvent.click(screen.getByTestId('hide-expired-toggle'));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'GET' && c.url.includes('expired=false'))).toBe(true);
    });
    // Initial load must NOT carry the filter.
    expect(calls[0].url.includes('expired=false')).toBe(false);
  });
});

describe('EnrollmentKeyManager — delete expired', () => {
  it('keeps the button enabled even when no listed key is expired', async () => {
    // The button must stay enabled regardless of what's on the current page/filter,
    // since expired keys may exist off-page or be hidden by the "Hide expired" toggle.
    routeFetch([makeRow({ expiresAt: FUTURE })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText('Prod key');
    expect((screen.getByTestId('delete-expired-keys') as HTMLButtonElement).disabled).toBe(false);
  });

  it('purges via POST and reads the list again when an expired key is present', async () => {
    const calls = routeFetch([makeRow({ id: 'k-exp', name: 'Old key', expiresAt: PAST })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText('Old key');

    const btn = screen.getByTestId('delete-expired-keys') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);

    // ConfirmDialog appears; confirm it once it has counted.
    await screen.findByText(/2 expired enrollment keys/);
    fireEvent.click(await screen.findByTestId('confirm-delete-expired-keys'));

    await waitFor(() => {
      expect(
        calls.some((c) => c.method === 'POST' && c.url.startsWith('/enrollment-keys/purge-expired')),
      ).toBe(true);
    });
    // A refetch (GET) happens after the purge.
    const postIdx = calls.findIndex((c) => c.method === 'POST');
    await waitFor(() => expect(calls.slice(postIdx + 1).some((c) => c.method === 'GET')).toBe(true));
  });
});

describe('EnrollmentKeyManager — create form site selector', () => {
  const EMPTY = 'No enrollment keys found. Create one to get started.';

  it('submits the selected siteId (and orgId) in the create POST body', async () => {
    seedOrgState({
      currentOrgId: 'org-1',
      organizations: [makeOrg('org-1', 'Org One'), makeOrg('org-2', 'Org Two')],
    });
    const calls = routeFetch([], [
      makeSite({ id: 'site-a', name: 'Site A' }),
      makeSite({ id: 'site-b', name: 'Site B' }),
    ]);
    render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);

    fireEvent.click(screen.getByText('Create Key'));
    fireEvent.change(screen.getByPlaceholderText('e.g., Production servers'), {
      target: { value: 'CI key' },
    });

    // Pick a specific site — proves the selection flows into the request body.
    // The site list loads async (fetched per selected org). Waiting for the
    // option alone is racy: options commit one render before sitesLoading flips
    // false (separate .then/.finally state updates), and the default-site
    // effect runs after that commit — a change fired inside that window is
    // lost and the default (site-a) wins. Wait for the settled state instead:
    // select enabled AND defaulted to the first site.
    const siteSelect = screen.getByTestId('enrollment-key-site-select');
    await waitFor(() => {
      expect(siteSelect).toBeEnabled();
      expect(siteSelect).toHaveValue('site-a');
    });
    fireEvent.change(siteSelect, { target: { value: 'site-b' } });

    const submit = document.querySelector('form button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => {
      expect(calls.some((c) => c.url === '/enrollment-keys' && c.method === 'POST')).toBe(true);
    });
    const post = calls.find((c) => c.url === '/enrollment-keys' && c.method === 'POST');
    expect(post?.body?.siteId).toBe('site-b');
    expect(post?.body?.orgId).toBe('org-1');
  });

  it('ties each create-form label to its control and each help text to the control it explains', async () => {
    seedOrgState({
      currentOrgId: 'org-1',
      organizations: [makeOrg('org-1', 'Org One'), makeOrg('org-2', 'Org Two')],
    });
    routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);

    fireEvent.click(screen.getByText('Create Key'));

    // getByLabelText resolves through htmlFor/id, so it fails for a bare <label>.
    expect(screen.getByLabelText('Name')).toBe(screen.getByPlaceholderText('e.g., Production servers'));
    expect(screen.getByLabelText('Organization')).toBe(screen.getByTestId('enrollment-key-org-select'));
    expect(screen.getByLabelText('Site')).toBe(screen.getByTestId('enrollment-key-site-select'));
    expect(screen.getByLabelText('Expires At (optional)')).toBe(screen.getByTestId('enrollment-key-expires-at'));
    expect(screen.getByLabelText('Max Usage (optional)')).toHaveAttribute('type', 'number');

    expect(screen.getByLabelText('Site')).toHaveAccessibleDescription(
      'Devices enrolled with this key are assigned to this site.',
    );
    expect(screen.getByLabelText('Max Usage (optional)')).toHaveAccessibleDescription(
      'Maximum number of agents that can enroll with this key.',
    );
    expect(screen.getByLabelText('Expires At (optional)')).toHaveAccessibleDescription(
      expect.stringContaining('Leave blank'),
    );
  });

  // #12853: with no site select rendered (no sites, or the sites request
  // failed) the Site <label> pointed its htmlFor at an id nothing carried.
  it.each([
    ['the organization has no sites', 'empty', 'This organization has no sites yet.'],
    ['the sites request fails', 'error', "Couldn't load sites for this organization."],
  ])('leaves no create-form label pointing at a missing control when %s', async (_case, mode, message) => {
    seedOrgState({ currentOrgId: 'org-1', organizations: [makeOrg('org-1', 'Org One')] });
    routeFetch([], []);
    if (mode === 'error') {
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((rawUrl: unknown, opts?: unknown) =>
        String(rawUrl ?? '').startsWith('/orgs/sites?')
          ? Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'boom' }) })
          : base(rawUrl, opts));
    }
    render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);

    fireEvent.click(screen.getByText('Create Key'));
    await screen.findByText(message);

    expect(screen.queryByTestId('enrollment-key-site-select')).toBeNull();
    const form = document.querySelector('form')!;
    expect(within(form).getByText('Site')).toBeInTheDocument();
    for (const label of Array.from(form.querySelectorAll('label[for]'))) {
      expect(document.getElementById(label.getAttribute('for')!), `label "${label.textContent}"`).not.toBeNull();
    }
  });

  it('rejects a past expiry inline, sets a min on the input, and does not submit', async () => {
    seedOrgState({ currentOrgId: 'org-1', organizations: [makeOrg('org-1', 'Org One')] });
    const calls = routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);

    fireEvent.click(screen.getByText('Create Key'));
    fireEvent.change(screen.getByPlaceholderText('e.g., Production servers'), {
      target: { value: 'Past key' },
    });
    const siteSelect = screen.getByTestId('enrollment-key-site-select');
    await waitFor(() => {
      expect(siteSelect).toBeEnabled();
      expect(siteSelect).toHaveValue('site-a');
    });

    const expiry = screen.getByTestId('enrollment-key-expires-at') as HTMLInputElement;
    expect(expiry.min).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

    fireEvent.change(expiry, { target: { value: '2020-01-01T00:00' } });
    expect(await screen.findByText('Expiry must be in the future.')).toBeInTheDocument();
    const submit = document.querySelector('form button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.submit(submit.closest('form')!);
    expect(calls.some((c) => c.url === '/enrollment-keys' && c.method === 'POST')).toBe(false);

    fireEvent.change(expiry, { target: { value: '' } });
    expect(screen.queryByText('Expiry must be in the future.')).toBeNull();
  });

  it('leaving the device-limit field blank never yields a single-use key: placeholder shows 50 and the body omits it so the server resolves the default (#4126 paper cut #31, #9616)', async () => {
    seedOrgState({
      currentOrgId: 'org-1',
      organizations: [makeOrg('org-1', 'Org One')],
    });
    const calls = routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);

    fireEvent.click(screen.getByText('Create Key'));
    fireEvent.change(screen.getByPlaceholderText('e.g., Production servers'), {
      target: { value: 'CI key' },
    });

    const siteSelect = screen.getByTestId('enrollment-key-site-select');
    await waitFor(() => {
      expect(siteSelect).toBeEnabled();
      expect(siteSelect).toHaveValue('site-a');
    });

    // The max-uses field is left untouched (blank) — the placeholder promises
    // a sane default, not a single-use key.
    const submit = document.querySelector('form button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => {
      expect(calls.some((c) => c.url === '/enrollment-keys' && c.method === 'POST')).toBe(true);
    });
    const post = calls.find((c) => c.url === '/enrollment-keys' && c.method === 'POST');
    // Defaults not loaded: the form omits the fields so the SERVER resolves the
    // partner/org default (never a single-use key, never an unvetted client value).
    expect(post?.body && 'maxUsage' in post.body).toBe(false);
    expect(post?.body && 'ttlMinutes' in post.body).toBe(false);
  });

  // #9616 — Create Key must honour the partner/org enrollment defaults the way
  // Add Device does, and say what a blank field means.
  describe('partner/org enrollment defaults (#9616)', () => {
    async function openCreateForm() {
      render(<EnrollmentKeyManager />);
      await screen.findByText(EMPTY);
      fireEvent.click(screen.getByText('Create Key'));
      fireEvent.change(screen.getByPlaceholderText('e.g., Production servers'), {
        target: { value: 'CI key' },
      });
      const siteSelect = screen.getByTestId('enrollment-key-site-select');
      await waitFor(() => {
        expect(siteSelect).toBeEnabled();
        expect(siteSelect).toHaveValue('site-a');
      });
    }
    const submitForm = () =>
      fireEvent.click(document.querySelector('form button[type="submit"]') as HTMLButtonElement);
    const postOf = (calls: ReturnType<typeof routeFetch>) =>
      calls.find((c) => c.url === '/enrollment-keys' && c.method === 'POST');

    function seedDefaults() {
      seedOrgState({
        currentOrgId: 'org-1',
        organizations: [makeOrg('org-1', 'Org One')],
        enrollmentDefaults: { ttlMinutes: 10080, deviceCount: 10, maxTtlMinutes: 525600 },
      });
    }

    it('shows the resolved device count and expiry as the blank-field meaning', async () => {
      seedDefaults();
      routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
      await openCreateForm();
      expect(screen.getByPlaceholderText('10 (org default)')).toBeInTheDocument();
      expect(screen.getByText('Leave blank for 7 days (org default). At most 365 days from now.')).toBeInTheDocument();
    });

    // #9876: direct load of /settings/enrollment-keys never runs the org
    // switcher's fetchSites, so the store's defaults are null.
    it('fetches the resolved defaults on mount when the store has none', async () => {
      seedOrgState({
        currentOrgId: 'org-1',
        organizations: [makeOrg('org-1', 'Org One')],
        enrollmentDefaults: null,
      });
      routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, opts?: RequestInit) => {
        if (url.startsWith('/orgs/sites?') && url.includes('includeEnrollmentDefaults=1')) {
          return Promise.resolve(
            jsonRes({
              data: [],
              enrollmentDefaults: { ttlMinutes: 1440, deviceCount: 7, maxTtlMinutes: 525600 },
            }),
          );
        }
        return base(url, opts);
      });
      render(<EnrollmentKeyManager />);
      await screen.findByText(EMPTY);
      fireEvent.click(screen.getByText('Create Key'));
      expect(await screen.findByPlaceholderText('7 (org default)')).toBeInTheDocument();
      expect(screen.getByText('Leave blank for 1 day (org default). At most 365 days from now.')).toBeInTheDocument();
    });

    it('sends the resolved device count and ttlMinutes (not expiresAt) when both are blank', async () => {
      seedDefaults();
      const calls = routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
      await openCreateForm();
      submitForm();
      await waitFor(() => expect(postOf(calls)).toBeTruthy());
      expect(postOf(calls)?.body?.maxUsage).toBe(10);
      expect(postOf(calls)?.body?.ttlMinutes).toBe(10080);
      expect(postOf(calls)?.body?.expiresAt).toBeUndefined();
    });

    it('an explicit expiry wins over the default and is sent as expiresAt only', async () => {
      seedDefaults();
      const calls = routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
      await openCreateForm();
      const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 16);
      fireEvent.change(screen.getByTestId('enrollment-key-expires-at'), {
        target: { value: nextWeek },
      });
      submitForm();
      await waitFor(() => expect(postOf(calls)).toBeTruthy());
      expect(typeof postOf(calls)?.body?.expiresAt).toBe('string');
      expect(postOf(calls)?.body?.ttlMinutes).toBeUndefined();
    });

    // #13797: the server refuses it, and said so in a toast about "ttlMinutes".
    it('says in the form that an expiry is above the maximum, and takes the last allowed minute', async () => {
      seedDefaults();
      const calls = routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
      await openCreateForm();
      const expiry = screen.getByTestId('enrollment-key-expires-at') as HTMLInputElement;
      const latest = expiry.max;
      expect(Math.abs(new Date(latest).getTime() - (Date.now() + 365 * 86_400_000))).toBeLessThan(2 * 60_000);

      fireEvent.change(expiry, { target: { value: '2999-01-01T00:00' } });
      expect(screen.getByRole('alert')).toHaveTextContent('Expiry can be at most 365 days from now.');
      expect(expiry).toHaveAccessibleDescription(expect.stringContaining('Expiry can be at most 365 days from now.'));
      const submit = document.querySelector('form button[type="submit"]') as HTMLButtonElement;
      expect(submit).toBeDisabled();
      fireEvent.submit(submit.closest('form')!);
      expect(postOf(calls)).toBeUndefined();

      fireEvent.change(expiry, { target: { value: latest } });
      expect(screen.queryByRole('alert')).toBeNull();
      submitForm();
      await waitFor(() => expect(postOf(calls)).toBeTruthy());
    });

    it('hints in the Usage column when the count came from the default', async () => {
      seedDefaults();
      routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
      const base = fetchWithAuth.getMockImplementation()!;
      let created = false;
      fetchWithAuth.mockImplementation((rawUrl: unknown, opts?: { method?: string; body?: string }) => {
        const url = String(rawUrl ?? '');
        if (url === '/enrollment-keys' && opts?.method === 'POST') {
          created = true;
          return Promise.resolve(jsonRes({ key: 'NEWKEY-123', id: 'k-new' }));
        }
        if (created && url.startsWith('/enrollment-keys?')) {
          return Promise.resolve(
            jsonRes({
              data: [makeRow({ id: 'k-new', maxUsage: 10 }), makeRow({ id: 'k-old', maxUsage: 10 })],
              pagination: { page: 1, limit: 50, total: 2 },
            }),
          );
        }
        return base(rawUrl, opts);
      });
      await openCreateForm();
      submitForm();
      expect(await screen.findByTestId('key-usage-default-k-new')).toHaveTextContent('default');
      expect(screen.queryByTestId('key-usage-default-k-old')).toBeNull();
    });

  it('removes the save-this-key banner when that key is deleted', async () => {
    routeFetch([], [makeSite({ id: 'site-a', name: 'Site A' })]);
    const base = fetchWithAuth.getMockImplementation()!;
    let created = false;
    let deleted = false;
    fetchWithAuth.mockImplementation((rawUrl: unknown, opts?: { method?: string; body?: string }) => {
      const url = String(rawUrl ?? '');
      if (url === '/enrollment-keys' && opts?.method === 'POST') {
        created = true;
        return Promise.resolve(jsonRes({ key: 'NEWKEY-123', id: 'k-new' }));
      }
      if (url === '/enrollment-keys/k-new' && opts?.method === 'DELETE') {
        deleted = true;
        return Promise.resolve(jsonRes({ success: true }));
      }
      if (created && url.startsWith('/enrollment-keys?')) {
        return Promise.resolve(
          jsonRes({
            data: deleted ? [] : [makeRow({ id: 'k-new', name: 'New key' })],
            pagination: { page: 1, limit: 50, total: deleted ? 0 : 1 },
          }),
        );
      }
      return base(rawUrl, opts);
    });
    await openCreateForm();
    submitForm();
    expect(await screen.findByText('NEWKEY-123')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for New key' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Key' }));
    await waitFor(() => expect(screen.queryByText('NEWKEY-123')).toBeNull());
  });
  });

  it('blocks submit and hides the site dropdown when the org has no sites', async () => {
    seedOrgState({
      currentOrgId: 'org-1',
      organizations: [makeOrg('org-1', 'Org One')],
    });
    routeFetch([]);
    render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);

    fireEvent.click(screen.getByText('Create Key'));
    // Fill the name so the only thing blocking submit is the missing site.
    fireEvent.change(screen.getByPlaceholderText('e.g., Production servers'), {
      target: { value: 'CI key' },
    });

    // The amber "no sites yet" guidance replaces the dropdown once the async
    // site load resolves empty.
    expect(await screen.findByText('This organization has no sites yet.')).toBeTruthy();
    const submit = document.querySelector('form button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(screen.queryByTestId('enrollment-key-site-select')).toBeNull();
  });

  it('renders the organization select only when more than one org is visible', async () => {
    // Single org → no org selector.
    seedOrgState({
      currentOrgId: 'org-1',
      organizations: [makeOrg('org-1', 'Org One')],
    });
    routeFetch([], [makeSite({ id: 'site-a' })]);
    const { unmount } = render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);
    fireEvent.click(screen.getByText('Create Key'));
    expect(screen.queryByTestId('enrollment-key-org-select')).toBeNull();
    unmount();

    // Multiple orgs → org selector present.
    seedOrgState({
      currentOrgId: 'org-1',
      organizations: [makeOrg('org-1', 'Org One'), makeOrg('org-2', 'Org Two')],
    });
    routeFetch([], [makeSite({ id: 'site-a' })]);
    render(<EnrollmentKeyManager />);
    await screen.findByText(EMPTY);
    fireEvent.click(screen.getByText('Create Key'));
    expect(screen.getByTestId('enrollment-key-org-select')).toBeTruthy();
  });

  // ------------------------------------------------------------------
  // #2992 — installer capacity in the usage cell.
  //
  // The Add-Device / guided-setup download paths mint no child enrollment key,
  // so the device count the operator chose lives only on the bootstrap token.
  // The key's own usage_count is inert on that path, which is why the row read
  // "0 / 1" for an installer built for 7 devices.
  // ------------------------------------------------------------------
  describe('installer usage (#2992)', () => {
    it('shows the installer device budget alongside the key\'s own counters', async () => {
      routeFetch([
        makeRow({
          id: 'k-installer',
          usageCount: 0,
          maxUsage: 1,
          installerTokens: { consumed: 0, max: 7 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      const installerCell = await screen.findByTestId('key-installer-usage-k-installer');
      expect(installerCell.textContent).toContain('0');
      expect(installerCell.textContent).toContain('7');

      // The key's own budget is still rendered — it is a real, separately
      // enforced counter, not something the installer figure replaces.
      expect(screen.getByTestId('key-usage-k-installer').textContent).toContain('0 / 1');
    });

    it('counts up as devices redeem the installer', async () => {
      routeFetch([
        makeRow({
          id: 'k-partial',
          usageCount: 0,
          maxUsage: 1,
          installerTokens: { consumed: 3, max: 7 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      const cell = await screen.findByTestId('key-installer-usage-k-partial');
      expect(cell.textContent).toContain('3');
      expect(cell.textContent).toContain('7');
    });

    // The design's justification for TWO lines rather than a replacement: some
    // keys carry both counters live (an installer-link child key accrues
    // usage_count from direct enrollments AND parents bootstrap tokens issued
    // by the one-time public-download route). Collapsing them would hide a real
    // budget, so both must render with their own numbers.
    it('renders both counters when a key has real usage AND installers', async () => {
      routeFetch([
        makeRow({
          id: 'k-both',
          usageCount: 4,
          maxUsage: 10,
          installerTokens: { consumed: 2, max: 3 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      expect((await screen.findByTestId('key-usage-k-both')).textContent).toContain('4 / 10');
      const installer = screen.getByTestId('key-installer-usage-k-both');
      expect(installer.textContent).toContain('2');
      expect(installer.textContent).toContain('3');
      // The two must stay distinct — neither folded into nor replacing the other.
      expect(installer.textContent).not.toContain('10');
    });

    it('renders nothing extra for a key that never minted an installer', async () => {
      routeFetch([makeRow({ id: 'k-plain', usageCount: 2, maxUsage: 10, installerTokens: null })]);
      render(<EnrollmentKeyManager />);

      await screen.findByTestId('key-usage-k-plain');
      expect(screen.queryByTestId('key-installer-usage-k-plain')).toBeNull();
      expect(screen.getByTestId('key-usage-k-plain').textContent).toContain('2 / 10');
    });

    // A response from an API that predates this field must not crash or render
    // a bare "/" — the property is optional on the wire.
    it('tolerates a list response with no installerTokens field at all', async () => {
      routeFetch([makeRow({ id: 'k-legacy', usageCount: 1, maxUsage: 5 })]);
      render(<EnrollmentKeyManager />);

      await screen.findByTestId('key-usage-k-legacy');
      expect(screen.queryByTestId('key-installer-usage-k-legacy')).toBeNull();
    });
  });

  // ------------------------------------------------------------------
  // #3039 — live vs expired installer capacity, and token-derived row status.
  //
  // The Add-Device parent key is a 60-minute container while the bootstrap
  // token minted from it can live a year, so neither the parent's expiry nor
  // the all-token capacity sum tells the truth on its own: a fully-expired
  // installer rendered "0 / 7" (reads as seven usable slots), and the badge
  // said Expired while the installer was still enrolling devices.
  // ------------------------------------------------------------------
  describe('installer capacity liveness (#3039)', () => {
    it('marks a fully-expired installer instead of rendering its slots as usable', async () => {
      routeFetch([
        makeRow({
          id: 'k-dead',
          usageCount: 0,
          maxUsage: 1,
          expiresAt: FUTURE,
          installerTokens: { consumed: 0, max: 7, liveConsumed: 0, liveMax: 0 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      const cell = await screen.findByTestId('key-installer-usage-k-dead');
      // Totals stay (stable historical figure) but the expired marker
      // withdraws the capacity claim.
      expect(cell.textContent).toContain('0 / 7');
      expect(cell.textContent?.toLowerCase()).toContain('expired');
    });

    it('splits live and expired slots when only some installers are still redeemable', async () => {
      routeFetch([
        makeRow({
          id: 'k-mixed',
          usageCount: 0,
          maxUsage: 1,
          installerTokens: { consumed: 4, max: 12, liveConsumed: 1, liveMax: 7 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      const cell = await screen.findByTestId('key-installer-usage-k-mixed');
      expect(cell.textContent).toContain('1 / 7');
      expect(cell.textContent?.toLowerCase()).toContain('live');
      // 12 − 7 = 5 dead slots, called out rather than folded into capacity.
      expect(cell.textContent).toContain('5');
    });

    it('keeps the row Active when the parent expired but its installer is live', async () => {
      routeFetch([
        makeRow({
          id: 'k-outlives',
          usageCount: 0,
          maxUsage: 1,
          siteId: 'site-a', // the Download gate needs a site — without one the
          // button never renders and the assertion below would pass vacuously
          expiresAt: PAST, // transient Add-Device parent, long dead
          installerTokens: { consumed: 2, max: 7, liveConsumed: 2, liveMax: 7 },
        }),
        // Positive control: a live parent with a site DOES get the Download
        // action — proves the absence assertion below isn't a translation or
        // markup artifact.
        makeRow({ id: 'k-live-parent', siteId: 'site-a', expiresAt: FUTURE }),
      ]);
      render(<EnrollmentKeyManager />);

      await screen.findByTestId('key-installer-usage-k-outlives');
      expect(screen.getAllByText('Active').length).toBe(2);
      expect(screen.queryByText('Expired')).toBeNull();
      // But the Download action follows the PARENT key, which the installer
      // routes 410 on once expired — a live token must not re-enable it. Only
      // the control row (live parent) may offer it.
      const downloads = async (id: string) => {
        fireEvent.click(screen.getByTestId(`enrollment-keys-menu-${id}`));
        const menu = await screen.findByRole('menu');
        const items = within(menu).queryAllByRole('menuitem', { name: /Download/ }).length;
        fireEvent.click(screen.getByTestId(`enrollment-keys-menu-${id}`));
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        return items;
      };
      expect(await downloads('k-outlives')).toBe(0);
      expect(await downloads('k-live-parent')).toBe(2);
    });

    it('shows Expired when both the parent and every installer token are dead', async () => {
      routeFetch([
        makeRow({
          id: 'k-all-dead',
          usageCount: 0,
          maxUsage: 1,
          expiresAt: PAST,
          installerTokens: { consumed: 3, max: 7, liveConsumed: 0, liveMax: 0 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      await screen.findByTestId('key-installer-usage-k-all-dead');
      expect(screen.getByText('Expired')).toBeTruthy();
      expect(screen.queryByText('Active')).toBeNull();
    });

    it('shows Exhausted when unexpired installers exist but every slot is claimed', async () => {
      routeFetch([
        makeRow({
          id: 'k-full',
          usageCount: 0,
          maxUsage: 1,
          expiresAt: PAST,
          installerTokens: { consumed: 7, max: 7, liveConsumed: 7, liveMax: 7 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      await screen.findByTestId('key-installer-usage-k-full');
      expect(screen.getByText('Exhausted')).toBeTruthy();
    });

    it('falls back to parent-based status when the API omits the live fields', async () => {
      // A legacy response must not have its expired badge flipped by guessing
      // every token alive.
      routeFetch([
        makeRow({
          id: 'k-legacy-status',
          usageCount: 0,
          maxUsage: 1,
          expiresAt: PAST,
          installerTokens: { consumed: 2, max: 7 },
        }),
      ]);
      render(<EnrollmentKeyManager />);

      await screen.findByTestId('key-installer-usage-k-legacy-status');
      expect(screen.getByText('Expired')).toBeTruthy();
      // The capacity line still renders in its pre-liveness form.
      expect(
        screen.getByTestId('key-installer-usage-k-legacy-status').textContent,
      ).toContain('2 / 7');
    });
  });
});

// #3964: the subtitle goes through <Trans>, whose markup parser used to escape
// the literal `<key>` in the locale value into the visible text "&lt;key>".
// Its `components={{ code }}` map was dead at the same time, because no locale
// variant carried a <code> tag for it to bind to.
describe('EnrollmentKeyManager — subtitle (#3964)', () => {
  it('renders the CLI placeholder as literal angle brackets, not an escaped entity', async () => {
    routeFetch([]);
    render(<EnrollmentKeyManager />);

    const subtitle = await screen.findByText(/Create and manage keys for agent enrollment/);
    expect(subtitle.textContent).toContain('breeze-agent enroll <key>');
    expect(subtitle.textContent).not.toContain('&lt;');
    expect(subtitle.textContent).not.toContain('&amp;');
  });

  it('binds the command to the styled <code> wrapper the components map provides', async () => {
    routeFetch([]);
    render(<EnrollmentKeyManager />);

    const subtitle = await screen.findByText(/Create and manage keys for agent enrollment/);
    const code = subtitle.querySelector('code');
    expect(code, 'the components={{ code }} map must actually bind').toBeTruthy();
    expect(code?.textContent).toBe('breeze-agent enroll <key>');
  });
});

// #9615: the row's "Download pre-configured installer" used to send no
// `count`, so the API's `?? 1` default built an installer that enrolled ONE
// device even for a key with 55 uses left. The row now asks how many devices
// (defaulting to the key's remaining uses, like Add Device's device-count
// field) and sends that as `count`.
describe('EnrollmentKeyManager — row installer download device count (#9615)', () => {
  const okInstaller = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Disposition': 'attachment; filename="breeze.msi"' }),
      blob: async () => new Blob(['msi']),
      json: async () => ({}),
    } as unknown as Response);

  function routeInstallerFetch(list: Row[], installer: () => Promise<Response> = okInstaller) {
    const calls = routeFetch(list);
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((rawUrl: unknown, opts?: { method?: string; body?: string }) => {
      const url = String(rawUrl ?? '');
      if (url.includes('/installer/')) {
        calls.push({ url, method: opts?.method ?? 'GET' });
        return installer();
      }
      return base(rawUrl, opts);
    });
    return calls;
  }

  beforeEach(() => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:installer'),
      revokeObjectURL: vi.fn(),
    });
  });

  async function openInstallerDialog(platform: 'Windows (.msi)' | 'macOS (.zip)', row = 0) {
    await screen.findAllByText('Prod key');
    fireEvent.click(screen.getAllByRole('button', { name: 'Actions for Prod key' })[row]!);
    fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(platform.replace(/[()]/g, '\\$&')) }));
    return (await screen.findByTestId('installer-device-count')) as HTMLInputElement;
  }

  const installerCalls = (calls: Array<{ url: string }>) =>
    calls.filter((c) => c.url.includes('/installer/'));

  it("defaults the device count to the key's remaining uses and sends it as count", async () => {
    const calls = routeInstallerFetch([
      makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 55, usageCount: 3 }),
    ]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('Windows (.msi)');
    expect(input.value).toBe('52');
    // Nothing is minted until the admin confirms.
    expect(installerCalls(calls)).toHaveLength(0);

    fireEvent.click(screen.getByTestId('installer-download-confirm'));

    await waitFor(() => expect(installerCalls(calls)).toHaveLength(1));
    expect(installerCalls(calls)[0].url).toBe('/enrollment-keys/k-1/installer/windows?count=52');
  });

  it('sends the device count the admin entered (macOS)', async () => {
    const calls = routeInstallerFetch([
      makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 55, usageCount: 0 }),
    ]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('macOS (.zip)');
    fireEvent.change(input, { target: { value: '10' } });
    fireEvent.click(screen.getByTestId('installer-download-confirm'));

    await waitFor(() => expect(installerCalls(calls)).toHaveLength(1));
    expect(installerCalls(calls)[0].url).toBe('/enrollment-keys/k-1/installer/macos?count=10');
  });

  it("refuses a count above the key's remaining uses", async () => {
    const calls = routeInstallerFetch([
      makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 5, usageCount: 2 }),
    ]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('Windows (.msi)');
    expect(input.value).toBe('3');
    fireEvent.change(input, { target: { value: '4' } });

    const confirm = screen.getByTestId('installer-download-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(installerCalls(calls)).toHaveLength(0);
  });

  it.each(['0', '', '2.5'])('refuses a non-positive-integer count (%j)', async (value) => {
    const calls = routeInstallerFetch([
      makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: null }),
    ]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('Windows (.msi)');
    fireEvent.change(input, { target: { value } });

    const confirm = screen.getByTestId('installer-download-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(installerCalls(calls)).toHaveLength(0);
  });

  it('defaults an unlimited key to the product default device count', async () => {
    const calls = routeInstallerFetch([
      makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: null, usageCount: 7 }),
    ]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('Windows (.msi)');
    expect(input.value).toBe('50');
    fireEvent.click(screen.getByTestId('installer-download-confirm'));

    await waitFor(() => expect(installerCalls(calls)).toHaveLength(1));
    expect(installerCalls(calls)[0].url).toBe('/enrollment-keys/k-1/installer/windows?count=50');
  });

  it('cancel closes the dialog without minting an installer', async () => {
    const calls = routeInstallerFetch([
      makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 55 }),
    ]);
    render(<EnrollmentKeyManager />);

    await openInstallerDialog('Windows (.msi)');
    fireEvent.click(screen.getByTestId('installer-download-cancel'));

    expect(screen.queryByTestId('installer-device-count')).toBeNull();
    expect(installerCalls(calls)).toHaveLength(0);
  });

  it.each([
    ['100000', false],
    ['100001', true],
  ])('bounds an unlimited key at the route maximum (%s)', async (value, disabled) => {
    routeInstallerFetch([makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: null })]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('Windows (.msi)');
    fireEvent.change(input, { target: { value } });
    expect((screen.getByTestId('installer-download-confirm') as HTMLButtonElement).disabled).toBe(disabled);
  });

  it('uses the singular form when one enrollment is left', async () => {
    routeInstallerFetch([makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 5, usageCount: 4 })]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('Windows (.msi)');
    expect(input.value).toBe('1');
    expect(screen.getByText('This key has 1 enrollment left.')).toBeTruthy();
  });

  it("reopening for another key starts from that key's default, not the last value", async () => {
    routeInstallerFetch([
      makeRow({ id: 'k-a', siteId: 's-1', siteName: 'HQ', maxUsage: 55, usageCount: 0 }),
      makeRow({ id: 'k-b', siteId: 's-1', siteName: 'HQ', maxUsage: 8, usageCount: 0 }),
    ]);
    render(<EnrollmentKeyManager />);

    const first = await openInstallerDialog('Windows (.msi)', 0);
    fireEvent.change(first, { target: { value: '30' } });
    fireEvent.click(screen.getByTestId('installer-download-cancel'));

    const second = await openInstallerDialog('Windows (.msi)', 1);
    expect(second.value).toBe('8');
  });

  it('stays open showing progress until the download settles', async () => {
    let finish!: (r: Response) => void;
    routeInstallerFetch(
      [makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 55 })],
      () => new Promise<Response>((resolve) => { finish = resolve; }),
    );
    render(<EnrollmentKeyManager />);

    await openInstallerDialog('Windows (.msi)');
    fireEvent.click(screen.getByTestId('installer-download-confirm'));

    const confirm = await screen.findByTestId('installer-download-confirm');
    await waitFor(() => expect(confirm.textContent).toBe('Downloading...'));
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    finish(await okInstaller());
    await waitFor(() => expect(screen.queryByTestId('installer-device-count')).toBeNull());
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('surfaces a failed download in the page error banner and closes the dialog', async () => {
    routeInstallerFetch(
      [makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 55 })],
      () => Promise.resolve(jsonRes({ error: 'Enrollment key usage exhausted' }, false, 410)),
    );
    render(<EnrollmentKeyManager />);

    await openInstallerDialog('Windows (.msi)');
    fireEvent.click(screen.getByTestId('installer-download-confirm'));

    expect(await screen.findByText('Enrollment key usage exhausted')).toBeTruthy();
    expect(screen.queryByTestId('installer-device-count')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('Escape closes the dialog without minting an installer', async () => {
    const calls = routeInstallerFetch([makeRow({ siteId: 's-1', siteName: 'HQ', maxUsage: 55 })]);
    render(<EnrollmentKeyManager />);

    const input = await openInstallerDialog('Windows (.msi)');
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(screen.queryByTestId('installer-device-count')).toBeNull();
    expect(installerCalls(calls)).toHaveLength(0);
  });
});
