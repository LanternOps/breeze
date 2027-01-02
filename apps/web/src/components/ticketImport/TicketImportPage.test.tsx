import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { fetchMock, toastMock, authState, claimsState, orgStore } = vi.hoisted(() => ({
  orgStore: { organizations: [] as unknown[], organizationsFailure: null as string | null, fetchOrganizations: vi.fn() },
  fetchMock: vi.fn(),
  toastMock: vi.fn(),
  authState: { canManagePartnerWide: true as boolean | undefined, permissions: undefined as { resource: string; action: string }[] | undefined },
  claimsState: {
    value: { status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9' } } as unknown,
  },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchMock,
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { id: 'user-me', ...authState } }),
}));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => claimsState.value }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector(orgStore),
}));
vi.mock('../shared/Toast', () => ({ showToast: toastMock }));

import TicketImportPage from './TicketImportPage';
import { SOURCE_ID, WINDOW_ID, json, migrationWindow, preflight, sourceDetail } from './testFixtures';

const listed = sourceDetail();
const listedSource = Object.fromEntries(Object.entries(listed).filter(([key]) => key !== 'mappings'));

function route(over: { detail?: () => Response } = {}) {
  fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url === '/ticket-imports/modules') return json(200, { data: [{ id: 'zammad', label: 'Zammad 7.2', optionsSchema: null }] });
    if (method === 'GET' && url === '/ticket-imports/sources') return json(200, { data: [listedSource] });
    if (method === 'GET' && url === `/ticket-imports/sources/${SOURCE_ID}`) return over.detail?.() ?? json(200, { data: listed });
    if (method === 'GET' && url === `/ticket-imports/sources/${SOURCE_ID}/runs`) return json(200, { data: [] });
    if (method === 'GET' && url === '/migration-windows') return json(200, { data: [migrationWindow({ status: 'closed', closedReason: 'closed_by_admin', closedAt: '2026-11-13T00:00:00.000Z' })] });
    if (method === 'GET' && url === '/partner-service-principals') return json(200, { data: [] });
    if (method === 'GET' && url === '/ticket-categories') return json(200, { data: [] });
    if (method === 'POST' && url === `/ticket-imports/sources/${SOURCE_ID}/preflight`) return json(200, { data: preflight() });
    return json(404, { error: `unrouted ${method} ${url}` });
  });
}
const importReads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/ticket-imports'));

function setHash(hash: string) {
  window.history.replaceState(null, '', `/tickets/import${hash}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(orgStore, {
    organizations: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Acme', status: 'active' }], organizationsFailure: null,
  });
  authState.canManagePartnerWide = true;
  authState.permissions = [{ resource: '*', action: '*' }];
  claimsState.value = { status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9' } };
  setHash('');
});

it('handles Back between its steps itself: an entry without a state gets the one the router needs', async () => {
  route();
  render(<TicketImportPage />);
  await waitFor(() => expect(importReads()).not.toHaveLength(0));
  expect(window.history.state).toMatchObject({ index: expect.any(Number) });
});

describe('TicketImportPage — access (#8313 W6)', () => {
  it('refuses a partner user without access to every org, and reads nothing', async () => {
    authState.canManagePartnerWide = false;
    route();
    render(<TicketImportPage />);
    expect(screen.getByTestId('ticket-import-denied')).toBeInTheDocument();
    await Promise.resolve();
    expect(importReads()).toHaveLength(0);
  });

  // The reads ask for organizations:read, every step that changes something for organizations:write.
  it.each([
    ['only reads organizations', [{ resource: 'organizations', action: 'read' }]],
    ['has neither permission', [{ resource: 'tickets', action: 'write' }]],
    ['may edit organizations but not read them', [{ resource: 'organizations', action: 'write' }]],
  ])('refuses a partner administrator who %s, reads nothing and names what is missing', async (_name, permissions) => {
    authState.permissions = permissions;
    route();
    render(<TicketImportPage />);
    expect(screen.getByTestId('ticket-import-denied')).toHaveTextContent('permission to view and edit organizations');
    expect(screen.getByTestId('ticket-import-denied')).toHaveTextContent('access to all organizations');
    await Promise.resolve();
    expect(importReads()).toHaveLength(0);
  });

  it('opens with both permissions', async () => {
    authState.permissions = [{ resource: 'organizations', action: 'read' }, { resource: 'organizations', action: 'write' }];
    route();
    render(<TicketImportPage />);
    expect(screen.queryByTestId('ticket-import-denied')).toBeNull();
    await waitFor(() => expect(importReads()).not.toHaveLength(0));
  });

  it('waits while the permissions are not known yet', () => {
    authState.permissions = undefined;
    authState.canManagePartnerWide = undefined;
    route();
    render(<TicketImportPage />);
    expect(screen.getByTestId('ticket-import-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-denied')).toBeNull();
  });

  it('refuses an organization or system session', () => {
    route();
    for (const scope of ['organization', 'system']) {
      claimsState.value = { status: 'resolved', claims: { scope, orgId: null, partnerId: null } };
      const view = render(<TicketImportPage />);
      expect(screen.getByTestId('ticket-import-denied')).toBeInTheDocument();
      view.unmount();
    }
  });

  it('waits while the session is not known yet', () => {
    claimsState.value = { status: 'unresolved' };
    route();
    render(<TicketImportPage />);
    expect(screen.getByTestId('ticket-import-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-denied')).toBeNull();
  });
});

describe('TicketImportPage — hash state (#8313 W6)', () => {
  it('lists the sources and opening one writes #source=<id>&step=preflight', async () => {
    route();
    render(<TicketImportPage />);
    fireEvent.click(await screen.findByTestId(`ticket-import-source-open-${SOURCE_ID}`));
    expect(window.location.hash).toBe(`#source=${SOURCE_ID}&step=preflight`);
    expect(await screen.findByTestId('ticket-import-preflight')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-import-current-source')).toHaveTextContent('Zammad');
  });

  it('"Connect a source" writes #step=connect and shows the connect form', async () => {
    route();
    render(<TicketImportPage />);
    fireEvent.click(await screen.findByTestId('ticket-import-connect-new'));
    expect(window.location.hash).toBe('#step=connect');
    expect(await screen.findByTestId('ticket-import-connect')).toBeInTheDocument();
  });

  it('a deep link lands on its step, and the stepper moves between steps through the hash', async () => {
    setHash(`#source=${SOURCE_ID}&step=mappings`);
    route();
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-mappings')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-import-step-mappings')).toBeInTheDocument();
    // Step 4 (index 3) is the dry run.
    fireEvent.click(screen.getByTestId('setup-stepper-step-3'));
    expect(window.location.hash).toBe(`#source=${SOURCE_ID}&step=dry-run`);
    expect(await screen.findByTestId('ticket-import-run-dry_run')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('setup-stepper-step-7'));
    expect(await screen.findByTestId('ticket-import-close')).toBeInTheDocument();
    // The source's latest window, closed: its summary.
    expect(screen.getByTestId('ticket-import-close-summary')).toBeInTheDocument();
  });

  it('an unknown or deleted source says so', async () => {
    setHash(`#source=${SOURCE_ID}&step=preflight`);
    route({ detail: () => json(404, { error: 'not found', code: 'TICKET_IMPORT_SOURCE_NOT_FOUND' }) });
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-source-missing')).toBeInTheDocument();
  });

  it('shows the partner\'s migration windows with their summaries', async () => {
    route();
    render(<TicketImportPage />);
    expect(await screen.findByTestId(`ticket-import-window-row-${WINDOW_ID}`)).toHaveTextContent('5 tickets');
    fireEvent.click(screen.getByTestId(`ticket-import-window-toggle-${WINDOW_ID}`));
    expect(screen.getByTestId(`ticket-import-window-summary-${WINDOW_ID}`)).toHaveTextContent('Acme');
    expect(screen.queryByTestId(`ticket-import-window-close-${WINDOW_ID}`)).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/migration-windows', expect.objectContaining({ skipOrgIdInjection: true })));
  });

  it('a slow answer for a source left behind never replaces the current one', async () => {
    const OTHER = '99999999-9999-4999-8999-999999999999';
    let releaseFirst!: (r: Response) => void;
    route();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === `/ticket-imports/sources/${SOURCE_ID}`) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
      if (url === `/ticket-imports/sources/${OTHER}`) return json(200, { data: sourceDetail({ id: OTHER, label: 'Freshdesk' }) });
      if (url === `/ticket-imports/sources/${OTHER}/runs`) return json(200, { data: [] });
      return base(url, init);
    });
    setHash(`#source=${SOURCE_ID}&step=preflight`);
    render(<TicketImportPage />);
    await waitFor(() => expect(releaseFirst).toBeDefined());
    await act(async () => {
      window.location.hash = `#source=${OTHER}&step=preflight`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('ticket-import-current-source')).toHaveTextContent('Freshdesk');
    await act(async () => { releaseFirst(json(200, { data: sourceDetail({ label: 'Stale' }) })); });
    expect(screen.getByTestId('ticket-import-current-source')).toHaveTextContent('Freshdesk');
  });

  it('a failed source read offers a retry instead of loading forever', async () => {
    let fail = true;
    route({ detail: () => (fail ? json(500, { error: 'boom' }) : json(200, { data: listed })) });
    setHash(`#source=${SOURCE_ID}&step=preflight`);
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-source-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-source-loading')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByTestId('ticket-import-source-retry'));
    expect(await screen.findByTestId('ticket-import-preflight')).toBeInTheDocument();
  });

  it('shows what the connection test reported after connecting a source', async () => {
    route();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === '/partner-service-principals' && init?.method === 'POST') return json(201, { data: { id: '0a7d9c1e-2b3f-4a5d-8e6f-7a8b9c0d1e2f' } });
      if (url === '/ticket-imports/sources' && init?.method === 'POST') {
        return json(201, { data: { id: SOURCE_ID }, connect: { identity: { key: '2', name: null, email: null }, permissions: [], clockSkewMs: 0, warnings: [{ code: 'token_not_read_only' }] } });
      }
      return base(url, init);
    });
    setHash('#step=connect');
    render(<TicketImportPage />);
    fireEvent.change(await screen.findByTestId('ticket-import-connect-label'), { target: { value: 'Zammad' } });
    fireEvent.change(screen.getByTestId('ticket-import-connect-base-url'), { target: { value: 'https://helpdesk.example.com' } });
    fireEvent.change(screen.getByTestId('ticket-import-connect-token'), { target: { value: 'tok' } });
    fireEvent.click(screen.getByTestId('ticket-import-connect-submit'));
    expect(await screen.findByTestId('ticket-import-connect-report-token_not_read_only')).toHaveTextContent('Revoke it after the cutover');
    fireEvent.click(screen.getByTestId('ticket-import-connect-report-dismiss'));
    expect(screen.queryByTestId('ticket-import-connect-report')).toBeNull();
  });
});

describe('TicketImportPage — a read that failed is said', () => {
  const failures = [
    ['a 500', () => json(500, { error: 'boom' })],
    ['no answer', () => { throw new TypeError('Failed to fetch'); }],
  ] as const;
  /** `path` fails until `up()`. */
  function failing(path: string, fail: () => Response) {
    route();
    const base = fetchMock.getMockImplementation()!;
    let down = true;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => (down && url === path ? fail() : base(url, init)));
    return { up: () => { down = false; fetchMock.mockClear(); } };
  }
  const readPaths = () => fetchMock.mock.calls.map(([url]) => url);

  it.each(failures)('the help desks: in place of an empty choice, and Connect works after Retry (%s)', async (_name, fail) => {
    const server = failing('/ticket-imports/modules', fail);
    setHash('#step=connect');
    render(<TicketImportPage />);
    expect(await screen.findByText(/Could not load the supported help desks/)).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-connect-module')).toBeNull();
    fireEvent.change(screen.getByTestId('ticket-import-connect-label'), { target: { value: 'Zammad' } });
    fireEvent.change(screen.getByTestId('ticket-import-connect-base-url'), { target: { value: 'https://helpdesk.example.com' } });
    fireEvent.change(screen.getByTestId('ticket-import-connect-token'), { target: { value: 'tok' } });
    expect(screen.getByTestId('ticket-import-connect-submit')).toBeDisabled();
    server.up();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('ticket-import-connect-module')).toHaveValue('zammad'));
    expect(readPaths()).toEqual(['/ticket-imports/modules']);
    // What was typed is still there.
    await waitFor(() => expect(screen.getByTestId('ticket-import-connect-submit')).toBeEnabled());
  });

  it('the help desks refused: no Retry', async () => {
    failing('/ticket-imports/modules', () => json(403, { error: 'no' }));
    setHash('#step=connect');
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-connect-modules-failed')).toHaveTextContent("You don't have permission to view this.");
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it.each(failures)('the runs of a source (%s)', async (_name, fail) => {
    const server = failing(`/ticket-imports/sources/${SOURCE_ID}/runs`, fail);
    setHash(`#source=${SOURCE_ID}&step=dry-run`);
    render(<TicketImportPage />);
    expect(await screen.findByText(/Could not load the runs of this source/)).toBeInTheDocument();
    // The step still works.
    expect(screen.getByTestId('ticket-import-run-start')).toBeEnabled();
    server.up();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Could not load the runs of this source/)).toBeNull());
    expect(readPaths()).toEqual([`/ticket-imports/sources/${SOURCE_ID}/runs`]);
  });

  it.each(failures)('the sources, with Retry (%s)', async (_name, fail) => {
    const server = failing('/ticket-imports/sources', fail);
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-sources-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-sources-empty')).toBeNull();
    server.up();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId(`ticket-import-source-row-${SOURCE_ID}`)).toBeInTheDocument();
    expect(readPaths()).toEqual(['/ticket-imports/sources']);
  });

  it.each(failures)('the migration windows: the last step does not claim that there is none (%s)', async (_name, fail) => {
    const server = failing('/migration-windows', fail);
    setHash(`#source=${SOURCE_ID}&step=close`);
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-windows-failed')).toBeInTheDocument();
    await screen.findByTestId('ticket-import-current-source');
    expect(screen.queryByTestId('ticket-import-close-no-window')).toBeNull();
    server.up();
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]!);
    expect(await screen.findByTestId('ticket-import-close-summary')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-windows-failed')).toBeNull();
    expect(readPaths()).toEqual(['/migration-windows']);
  });

  it('an answer for a source that was left is dropped', async () => {
    route();
    const base = fetchMock.getMockImplementation()!;
    let answer: (res: Response) => void = () => {};
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => (
      url === `/ticket-imports/sources/${SOURCE_ID}/runs` ? new Promise<Response>((resolve) => { answer = resolve; }) : base(url, init)));
    setHash(`#source=${SOURCE_ID}&step=dry-run`);
    render(<TicketImportPage />);
    await screen.findByTestId('ticket-import-current-source');
    act(() => { setHash('#step=connect'); window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await screen.findByTestId('ticket-import-connect');
    await act(async () => { answer(json(500, { error: 'boom' })); });
    expect(screen.queryByText(/Could not load the runs of this source/)).toBeNull();
  });
});

describe('TicketImportPage — the organizations could not be read', () => {
  const lose = (denied: boolean) => Object.assign(orgStore, { organizations: [], organizationsFailure: denied ? 'denied' : 'failed' });

  it('says it on the list and on a step, and Retry reads them again', async () => {
    lose(false);
    route();
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-orgs-failed')).toHaveTextContent('The organizations could not be loaded.');
    orgStore.fetchOrganizations.mockClear();
    fireEvent.click(screen.getByTestId('ticket-import-orgs-failed-retry'));
    expect(orgStore.fetchOrganizations).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByTestId(`ticket-import-source-open-${SOURCE_ID}`));
    expect(await screen.findByTestId('ticket-import-preflight')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-import-orgs-failed')).toBeInTheDocument();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    lose(true);
    route();
    render(<TicketImportPage />);
    expect(await screen.findByTestId('ticket-import-orgs-failed')).toHaveTextContent(/permission/);
    expect(screen.queryByTestId('ticket-import-orgs-failed-retry')).toBeNull();
  });

  it('says nothing while they are known', async () => {
    route();
    render(<TicketImportPage />);
    await screen.findByTestId(`ticket-import-source-open-${SOURCE_ID}`);
    expect(screen.queryByTestId('ticket-import-orgs-failed')).toBeNull();
  });
});

describe('TicketImportPage — the mappings step', () => {
  /** The closed field of a source organization, and choosing from its list. */
  const mapped = (key: string) => screen.getByTestId(`ticket-import-mappings-org-${key}-trigger`);
  const choose = (key: string, orgId: string) => {
    fireEvent.click(mapped(key));
    fireEvent.click(screen.getByTestId(`ticket-import-mappings-org-${key}-option-${orgId}`));
  };
  const preflights = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/preflight'));
  async function openMappings() {
    setHash(`#source=${SOURCE_ID}&step=mappings`);
    route();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === `/ticket-imports/sources/${SOURCE_ID}/preflight`) return json(200, { data: preflight() });
      if (url === `/ticket-imports/sources/${SOURCE_ID}/mappings` && init?.method === 'PUT') return json(200, { data: {} });
      return base(url, init);
    });
    render(<TicketImportPage />);
    await screen.findByTestId('ticket-import-mappings-org-2');
  }
  const mapGlobex = () => choose('2', '11111111-1111-4111-8111-111111111111');

  it('a reload on it shows the mappings again', async () => {
    await openMappings();
    expect(preflights()).toHaveLength(1);
    expect(mapped('1')).toHaveTextContent('Acme');
  });

  it('asks before another step discards choices that are not saved', async () => {
    await openMappings();
    mapGlobex();
    fireEvent.click(screen.getByTestId('setup-stepper-step-3'));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#source=${SOURCE_ID}&step=mappings`);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mapped('2')).toHaveTextContent('Acme');
    fireEvent.click(screen.getByTestId('setup-stepper-step-3'));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(await screen.findByTestId('ticket-import-run-dry_run')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#source=${SOURCE_ID}&step=dry-run`);
  });

  it('asks before the page is left with them, also by a reload', async () => {
    await openMappings();
    const leave = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
    expect(leave()).toBe(false);
    mapGlobex();
    expect(leave()).toBe(true);
  });

  it('saving goes on to the next step without a question', async () => {
    await openMappings();
    mapGlobex();
    await waitFor(() => expect(screen.getByTestId('ticket-import-mappings-save')).toBeEnabled());
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    expect(await screen.findByTestId('ticket-import-run-dry_run')).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(window.location.hash).toBe(`#source=${SOURCE_ID}&step=dry-run`);
  });
});
