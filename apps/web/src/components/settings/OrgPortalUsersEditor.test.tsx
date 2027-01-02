import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const fetchWithAuth = vi.fn();
// The embedded access-request list fetches on mount; answer it separately so the
// per-test mockResolvedValueOnce sequences below only describe portal-users calls.
let requestsHandler: (url: string, init?: RequestInit) => Promise<unknown> = async () => ({
  ok: true, status: 200, json: async () => ({ data: [], hasMore: false }),
});
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: any[]) =>
    String(a[0]).includes('/portal-access-requests') ? requestsHandler(a[0], a[1]) : fetchWithAuth(...a),
  registerOrgIdProvider: vi.fn(),
  // Nobody, so the list saves no preferences among the requests counted here.
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: null }), { getState: () => ({ user: null }) }),
}));
// Each row is drawn twice, in the table and as a card; these tests read the table.
const one = vi.hoisted(() => ({ table: true }));
vi.mock('../shared/ResponsiveTable', async (orig) => {
  const real = await orig<typeof import('../shared/ResponsiveTable')>();
  return { ...real, ResponsiveTable: (props: Parameters<typeof real.ResponsiveTable>[0]) => (one.table ? props.table : real.ResponsiveTable(props)) };
});
const session = vi.hoisted(() => ({ grants: ['organizations:read', 'organizations:write'] }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => session.grants.includes(`${resource}:${action}`) }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// runAction surfaces success/warning/error toasts via showToast from ../shared/Toast.
const showToastMock = vi.fn();
vi.mock('../shared/Toast', () => ({
  showToast: (...a: unknown[]) => showToastMock(...a),
}));

import OrgPortalUsersEditor from './OrgPortalUsersEditor';
import { openMenu, shownIds } from './settingsListTestKit';
import { asksBeforeLeaving } from './unsavedFormsFixture';

const ORG_ID = '7c0a1f7e-1111-4222-8333-444455556666';
const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => (data) });

/** An action of a row: its button, or the item of its menu, which this opens. */
const rowAction = (id: string, user: string): HTMLElement | null => {
  const button = screen.queryByTestId(`portal-users-inline-${id}-${user}`);
  if (button) return button;
  openMenu(`portal-users-menu-${user}`);
  return screen.queryByTestId(`portal-users-action-${id}-${user}`);
};
const findAction = (id: string, user: string) => waitFor(() => {
  const found = rowAction(id, user);
  if (!found) throw new Error(`the row of ${user} does not offer ${id}`);
  return found;
});
const press = async (id: string, user: string) => {
  fireEvent.click(await findAction(id, user));
  await act(async () => {});
};

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/settings/organization#portal');
  one.table = true;
  vi.clearAllMocks();
  requestsHandler = async () => ({ ok: true, status: 200, json: async () => ({ data: [], hasMore: false }) });
});

describe('OrgPortalUsersEditor', () => {
  it('a long address breaks before its @ and its dots, and inside a word only where nothing else helps', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [
      { id: 'pu-1', email: 'firstname.lastname@example.com', name: 'A', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, browserAccess: 'none', identityProviders: [] },
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    const address = await screen.findByText('firstname.lastname@example.com');
    expect(address.innerHTML).toBe('firstname<wbr>.lastname<wbr>@example<wbr>.com');
    expect(address).not.toHaveClass('break-all');
  });

  it('badges show identity providers and no browser access', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [
      { id: 'pu-1', email: 'a@acme.example', name: 'A', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, browserAccess: 'none', identityProviders: ['entra', 'google'] },
      { id: 'pu-2', email: 'b@acme.example', name: null, status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, browserAccess: 'granted', identityProviders: [] }
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByTestId('portal-user-badge-entra-pu-1')).toHaveTextContent('Microsoft sign-in'));
    expect(screen.getByTestId('portal-user-badge-google-pu-1')).toHaveTextContent('Google sign-in');
    expect(screen.getByTestId('portal-user-badge-no-browser-pu-1')).toHaveTextContent('No browser access');
    expect(screen.queryByTestId('portal-user-badge-no-browser-pu-2')).toBeNull();
    expect(screen.queryByTestId('portal-user-badge-entra-pu-2')).toBeNull();
  });

  it('says when the invitation mail did not go out', async () => {
    const invited = { name: null, status: 'invited', effectiveStatus: 'pending_setup', lastLoginAt: null, invitedAt: null, browserAccess: 'granted', identityProviders: [] };
    fetchWithAuth.mockResolvedValue(ok({ data: [
      { ...invited, id: 'pu-1', email: 'a@acme.example', inviteMail: 'not_sent' },
      { ...invited, id: 'pu-2', email: 'b@acme.example', inviteMail: 'sent' },
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByTestId('portal-user-invite-mail-pu-1')).toHaveTextContent('Email not sent'));
    expect(screen.queryByTestId('portal-user-invite-mail-pu-2')).toBeNull();
  });

  // W4 (#11381): MSP grants browser access to an add-in account (no epoch bump server-side).
  it('grant browser access calls the route and reloads', async () => {
    const addin = { id: 'pu-1', email: 'a@acme.example', name: 'A', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, browserAccess: 'none', identityProviders: ['entra'] };
    const browser = { id: 'pu-2', email: 'b@acme.example', name: null, status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, browserAccess: 'granted', identityProviders: [] };
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [addin, browser] }))
      .mockResolvedValueOnce(ok({ data: { browserAccess: 'granted' } }))
      .mockResolvedValueOnce(ok({ data: [{ ...addin, browserAccess: 'granted' }, browser] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    const grant = await findAction('grant-browser', 'pu-1');
    expect(grant).toHaveTextContent('Give browser access');
    expect(rowAction('grant-browser', 'pu-2')).toBeNull();
    fireEvent.click(grant);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
    expect(fetchWithAuth.mock.calls[1][0]).toBe(`/orgs/organizations/${ORG_ID}/portal-users/pu-1/browser-access`);
    expect(fetchWithAuth.mock.calls[1][1]).toMatchObject({ method: 'POST' });
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Browser access granted' }));
    await waitFor(() => expect(rowAction('grant-browser', 'pu-1')).toBeNull());
  });

  it('a failed browser-access grant toasts an error, skips the reload and leaves the action available', async () => {
    const addin = { id: 'pu-1', email: 'a@acme.example', name: 'A', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, browserAccess: 'none', identityProviders: ['entra'] };
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [addin] }))
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Portal account is disabled', code: 'PORTAL_ACCOUNT_TRANSITION_REFUSED' }) });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await press('grant-browser', 'pu-1');
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(fetchWithAuth).toHaveBeenCalledTimes(2); // no reload after the failure
    await waitFor(() => expect(rowAction('grant-browser', 'pu-1')!).not.toHaveAttribute('aria-disabled'));
  });

  it('an approval reloads the users table without unmounting the request list', async () => {
    let users = [] as unknown[];
    let pending = [{ id: 'r1', email: 'new@acme.example', name: null, source: 'self', status: 'pending', requestedAt: '2026-11-01T00:00:00Z', lastRequestedAt: '2026-11-01T00:00:00Z', expiresAt: '2026-12-01T00:00:00Z', decidedAt: null, decidedBy: null, portalUserId: null, accountExists: false, domainVerified: true }];
    requestsHandler = async (url: string) => {
      if (url.endsWith('/r1/approve')) {
        pending = [];
        users = [{ id: 'pu-9', email: 'new@acme.example', name: null, status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null }];
        return ok({ data: { outcome: 'account_created', portalUserId: 'pu-9' } });
      }
      return ok({ data: pending, hasMore: false });
    };
    fetchWithAuth.mockImplementation(async () => ok({ data: users }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-access-request-approve-r1'));
    await waitFor(() => expect(screen.getByTestId('portal-users-table-row-pu-9')).toBeInTheDocument());
    expect(screen.queryByText(/loading/i)).toBeNull();
  });

  it('a failed silent users reload after an approval keeps the table and request list and says that the list is old', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const existing = { id: 'pu-1', email: 'a@acme.example', name: 'A', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null };
    let usersCalls = 0;
    const pending = [{ id: 'r1', email: 'new@acme.example', name: null, source: 'self', status: 'pending', requestedAt: '2026-11-01T00:00:00Z', lastRequestedAt: '2026-11-01T00:00:00Z', expiresAt: '2026-12-01T00:00:00Z', decidedAt: null, decidedBy: null, portalUserId: null, accountExists: false, domainVerified: true }];
    requestsHandler = async (url: string) => {
      if (url.endsWith('/r1/approve')) return ok({ data: { outcome: 'account_created', portalUserId: 'pu-9' } });
      return ok({ data: pending, hasMore: false });
    };
    fetchWithAuth.mockImplementation(async () => {
      usersCalls += 1;
      return usersCalls === 1 ? ok({ data: [existing] }) : { ok: false, status: 500, json: async () => ({}) };
    });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await screen.findByTestId('portal-users-table-row-pu-1');
    fireEvent.click(await screen.findByTestId('portal-access-request-approve-r1'));
    expect(await screen.findByTestId('portal-users-refresh-error')).toHaveTextContent("Couldn't refresh the portal users");
    expect(usersCalls).toBe(2);
    expect(screen.queryByTestId('portal-users-load-error')).toBeNull();
    expect(screen.getByTestId('portal-users-table-row-pu-1')).toBeInTheDocument();
    expect(screen.getByTestId('portal-access-request-approve-r1')).toBeInTheDocument();
    warn.mockRestore();
  });

  const person = (id: string, over: Record<string, unknown> = {}) => ({
    id, email: `${id}@acme.example`, name: null, status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null, ...over,
  });
  const shownUsers = () => shownIds('portal-users');

  it('a removal whose refresh fails says that the list is old, and offers nothing on its rows until Retry worked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let removed = false;
    let refuse = true;
    requestsHandler = async () => ok({ data: [{ ...person('r1'), source: 'self', status: 'pending', requestedAt: '2026-11-01T00:00:00Z', lastRequestedAt: '2026-11-01T00:00:00Z', expiresAt: '2026-12-01T00:00:00Z', decidedAt: null, decidedBy: null, portalUserId: null, accountExists: false, domainVerified: true }], hasMore: false });
    const others = [
      person('b', { status: 'invited', effectiveStatus: 'pending_setup' }),
      person('c', { status: 'disabled', effectiveStatus: 'disabled', identities: [{ id: 'i1', provider: 'entra', disabledAt: '2026-11-01T00:00:00Z', disabledBlockers: ['entra_directory'], disabledReason: null }] }),
    ];
    fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') { removed = true; return ok({ data: {} }); }
      if (removed && refuse) return { ok: false, status: 500, json: async () => ({}) };
      return ok({ data: removed ? others : [person('a'), ...others] });
    });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click((await screen.findAllByLabelText('Select r1@acme.example'))[0]!);
    await press('delete', 'a');
    fireEvent.click(screen.getByTestId('portal-user-delete-confirm'));

    const notice = await screen.findByTestId('portal-users-refresh-error');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(shownUsers()).toEqual(['b', 'c']);
    expect(screen.getAllByLabelText('Select r1@acme.example')[0]!).toBeChecked();
    for (const id of ['portal-users-bulk-invite', 'portal-user-disable-a', 'portal-user-delete-a', 'portal-user-delete-b',
      'portal-user-resend-b', 'portal-user-enable-c', 'portal-user-identity-restore-i1', 'portal-user-identity-remove-i1']) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
    // A Retry that fails as well changes nothing of it.
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('portal-users-refresh-error')).toBeInTheDocument();
    expect(rowAction('delete', 'b')).toBeNull();

    refuse = false;
    fireEvent.click(within(screen.getByTestId('portal-users-refresh-error')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('portal-users-table-row-a')).toBeNull());
    expect(screen.queryByTestId('portal-users-refresh-error')).toBeNull();
    expect(rowAction('delete', 'b')!).toBeInTheDocument();
    expect(screen.getAllByLabelText('Select r1@acme.example')[0]!).toBeChecked();
    warn.mockRestore();
  });

  it('an open question about another person closes when the list turns out to be old', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let finish: () => void = () => {};
    let reads = 0;
    fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return new Promise((resolve) => { finish = () => resolve(ok({ data: {} })); });
      reads += 1;
      return reads === 1
        ? ok({ data: [person('a', { status: 'disabled', effectiveStatus: 'disabled' }), person('b')] })
        : { ok: false, status: 500, json: async () => ({}) };
    });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await press('enable', 'a');
    await press('disable', 'b');
    expect(screen.getByTestId('portal-user-disable-dialog')).toBeInTheDocument();
    finish();
    await screen.findByTestId('portal-users-refresh-error');
    await waitFor(() => expect(screen.queryByTestId('portal-user-disable-dialog')).toBeNull());
    warn.mockRestore();
  });

  it('a double click on Send sends one invitation, and the form is off limits until the answer', async () => {
    let answer: (value: unknown) => void = () => {};
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => (init?.method === 'POST'
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve(ok({ data: [] }))));
    const sent = () => fetchWithAuth.mock.calls.filter((c) => c[1]?.method === 'POST');
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-users-invite-open'));
    fireEvent.change(screen.getByTestId('portal-users-invite-email'), { target: { value: 'new@acme.example' } });
    const send = screen.getByTestId('portal-users-invite-submit');
    fireEvent.click(send);
    fireEvent.click(send);
    expect(sent()).toHaveLength(1);
    for (const id of ['portal-users-invite-email', 'portal-users-invite-name', 'portal-users-invite-message']) {
      expect(screen.getByTestId(id), id).toHaveAttribute('readonly');
    }
    for (const id of ['portal-users-invite-submit', 'portal-users-invite-cancel', 'portal-users-invite-modal-close']) {
      expect(screen.getByTestId(id), id).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByTestId(id));
    }
    expect(sent()).toHaveLength(1);
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();

    // A refusal gives the form back with what was typed.
    answer({ ok: false, status: 400, json: async () => ({ error: 'refused' }) });
    await waitFor(() => expect(send).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByTestId('portal-users-invite-email')).toHaveValue('new@acme.example');
    fireEvent.click(send);
    expect(sent()).toHaveLength(2);
    answer(ok({ data: {}, emailSent: true }));
    await waitFor(() => expect(screen.queryByTestId('portal-users-invite-modal')).toBeNull());
  });

  it('sorts by email, name, status and last login', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [
      person('b', { name: 'Ann', lastLoginAt: '2026-11-03T12:00:00Z' }),
      person('a', { name: 'Cy', status: 'disabled', effectiveStatus: 'disabled' }),
      person('c', { name: 'Bo', lastLoginAt: '2026-11-01T12:00:00Z' }),
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sort by Email' }));
    expect(shownUsers()).toEqual(['a', 'b', 'c']);
    fireEvent.click(screen.getByTestId('portal-users-table-sort-name'));
    expect(shownUsers()).toEqual(['b', 'c', 'a']);
    fireEvent.click(screen.getByTestId('portal-users-table-sort-lastLogin'));
    expect(shownUsers()).toEqual(['c', 'b', 'a']);
    fireEvent.click(screen.getByTestId('portal-users-table-sort-status'));
    expect(shownUsers().at(-1)).toBe('a');
  });

  it('an action on the second page leaves the page, and the ticks of the requests above, where they are', async () => {
    requestsHandler = async () => ok({ data: [{ ...person('r1'), source: 'self', status: 'pending', requestedAt: '2026-11-01T00:00:00Z', lastRequestedAt: '2026-11-01T00:00:00Z', expiresAt: '2026-12-01T00:00:00Z', decidedAt: null, decidedBy: null, portalUserId: null, accountExists: false, domainVerified: true }], hasMore: false });
    fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'PATCH'
      ? ok({ data: {} })
      : ok({ data: Array.from({ length: 60 }, (_, i) => person(`p${String(i).padStart(2, '0')}`, i === 55 ? { status: 'disabled', effectiveStatus: 'disabled' } : {})) })));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click((await screen.findAllByLabelText('Select r1@acme.example'))[0]!);
    fireEvent.click(screen.getByTestId('portal-users-pager-next'));
    expect(shownUsers()).toHaveLength(10);
    await press('enable', 'p55');
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ message: 'User reactivated' })));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('portal-users-table-row-p55')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Select r1@acme.example')[0]!).toBeChecked();
  });

  it('offers no change without organizations:write, and still lists the people', async () => {
    session.grants = ['organizations:read'];
    fetchWithAuth.mockResolvedValue(ok({ data: [
      person('a', { browserAccess: 'none' }),
      person('b', { status: 'invited', effectiveStatus: 'pending_setup' }),
      person('c', { status: 'disabled', effectiveStatus: 'disabled', identities: [{ id: 'i1', provider: 'entra', disabledAt: '2026-11-01T00:00:00Z', disabledBlockers: ['entra_directory'], disabledReason: null }] }),
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    expect(await screen.findByText('a@acme.example')).toBeInTheDocument();
    expect(screen.getByTestId('identity-directory-disabled-i1')).toBeInTheDocument();
    for (const id of ['portal-users-invite-open', 'portal-users-bulk-invite', 'portal-users-menu-a', 'portal-users-inline-grant-browser-a',
      'portal-users-menu-b', 'portal-users-inline-resend-b', 'portal-users-menu-c', 'portal-users-inline-enable-c', 'portal-user-identity-restore-i1', 'portal-user-identity-remove-i1']) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
    session.grants = ['organizations:read', 'organizations:write'];
  });

  it('another organization starts anew, and a late answer of the former one is dropped', async () => {
    const answers: Array<(rows: unknown[]) => void> = [];
    fetchWithAuth.mockImplementation(() => new Promise((resolve) => { answers.push((rows) => resolve(ok({ data: rows }))); }));
    const { rerender } = render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    rerender(<OrgPortalUsersEditor orgId="other-org" />);
    answers[1]([person('new')]);
    expect(await screen.findByText('new@acme.example')).toBeInTheDocument();
    answers[0]([person('old')]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('old@acme.example')).toBeNull();
  });

  it('renders portal users with status badges', async () => {
    fetchWithAuth.mockResolvedValueOnce(ok({ data: [
      { id: 'pu-1', email: 'a@acme.example', name: 'A', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null },
      { id: 'pu-2', email: 'b@acme.example', name: null, status: 'active', effectiveStatus: 'pending_setup', lastLoginAt: null, invitedAt: null }
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByText('a@acme.example')).toBeInTheDocument());
    expect(screen.getByText('b@acme.example')).toBeInTheDocument();
    expect(screen.getByText(/pending setup/i)).toBeInTheDocument();
  });

  describe('disabling a portal user asks first', () => {
    const pat = { id: 'pu-1', email: 'pat@acme.example', name: 'Pat Doe', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null };
    const patches = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH');
    const openDialog = async (user: Record<string, unknown> = pat) => {
      fetchWithAuth.mockResolvedValueOnce(ok({ data: [user] }));
      render(<OrgPortalUsersEditor orgId={ORG_ID} />);
      await press('disable', 'pu-1');
      return screen.findByTestId('portal-user-disable-dialog');
    };

    it('names the person and says what happens, and sends nothing until it is confirmed', async () => {
      const dialog = await openDialog();
      expect(dialog).toHaveTextContent('Pat Doe (pat@acme.example)');
      expect(dialog).toHaveTextContent(
        "This account can't be used to sign in to this organization's portal, with a password, Microsoft or Google, until someone reactivates it. If it is signed in now, it is signed out.",
      );
      expect(patches()).toHaveLength(0);

      fetchWithAuth.mockResolvedValueOnce(ok({ data: { id: 'pu-1', status: 'disabled' } }));
      fetchWithAuth.mockResolvedValueOnce(ok({ data: [{ ...pat, status: 'disabled', effectiveStatus: 'disabled' }] }));
      fireEvent.click(screen.getByTestId('portal-user-disable-confirm'));
      await findAction('enable', 'pu-1');
      expect(patches()).toEqual([[`/orgs/organizations/${ORG_ID}/portal-users/pu-1`, expect.objectContaining({ body: JSON.stringify({ status: 'disabled' }) })]]);
      expect(screen.queryByTestId('portal-user-disable-dialog')).toBeNull();
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'User disabled' }));
    });

    it('uses the email address alone for a person without a name, and Cancel sends nothing', async () => {
      const dialog = await openDialog({ ...pat, name: null });
      expect(dialog).toHaveTextContent('pat@acme.example');
      expect(dialog).not.toHaveTextContent('(pat@acme.example)');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('portal-user-disable-dialog')).toBeNull());
      expect(patches()).toHaveLength(0);
    });

    it('locks the button and stays open while the request runs', async () => {
      await openDialog();
      fetchWithAuth.mockReturnValueOnce(new Promise(() => {}));
      const confirm = screen.getByTestId('portal-user-disable-confirm');
      fireEvent.click(confirm);
      await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'true'));
      fireEvent.click(confirm);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.getByTestId('portal-user-disable-dialog')).toBeInTheDocument();
      expect(rowAction('disable', 'pu-1')!).toHaveAttribute('aria-disabled', 'true');
      expect(patches()).toHaveLength(1);
    });

    it('a failure keeps the dialog open with the reason, and it can be tried again', async () => {
      const dialog = await openDialog();
      fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'This portal user is in an unknown state.' }) });
      fireEvent.click(screen.getByTestId('portal-user-disable-confirm'));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('This portal user is in an unknown state.');
      expect(showToastMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('portal-user-disable-confirm')).toHaveAttribute('aria-disabled', 'false');

      fetchWithAuth.mockResolvedValueOnce(ok({ data: { id: 'pu-1', status: 'disabled' } }));
      fetchWithAuth.mockResolvedValueOnce(ok({ data: [{ ...pat, status: 'disabled', effectiveStatus: 'disabled' }] }));
      fireEvent.click(screen.getByTestId('portal-user-disable-confirm'));
      await findAction('enable', 'pu-1');
      expect(patches()).toHaveLength(2);
    });

    it('a reason from an earlier try is gone when the question is opened again', async () => {
      const dialog = await openDialog();
      fetchWithAuth.mockRejectedValueOnce(new Error('offline'));
      fireEvent.click(screen.getByTestId('portal-user-disable-confirm'));
      await within(dialog).findByRole('alert');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await press('disable', 'pu-1');
      expect(within(await screen.findByTestId('portal-user-disable-dialog')).queryByRole('alert')).toBeNull();
    });

    it('another row that finishes meanwhile does not unlock the running request, and Cancel works before it starts', async () => {
      const off = { ...pat, id: 'pu-2', email: 'off@acme.example', name: null, status: 'disabled', effectiveStatus: 'disabled' };
      fetchWithAuth.mockResolvedValueOnce(ok({ data: [pat, off] }));
      render(<OrgPortalUsersEditor orgId={ORG_ID} />);
      let failOther: (response: unknown) => void = () => {};
      fetchWithAuth.mockReturnValueOnce(new Promise((resolve) => { failOther = resolve; }));
      await press('enable', 'pu-2');
      await press('disable', 'pu-1');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('portal-user-disable-dialog')).toBeNull());

      await press('disable', 'pu-1');
      fetchWithAuth.mockReturnValueOnce(new Promise(() => {}));
      fireEvent.click(await screen.findByTestId('portal-user-disable-confirm'));
      failOther({ ok: false, status: 409, json: async () => ({ error: 'no' }) });
      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'no' })));
      expect(screen.getByTestId('portal-user-disable-confirm')).toHaveAttribute('aria-disabled', 'true');
    });

    it('enabling needs no question', async () => {
      fetchWithAuth.mockResolvedValueOnce(ok({ data: [{ ...pat, status: 'disabled', effectiveStatus: 'disabled' }] }));
      render(<OrgPortalUsersEditor orgId={ORG_ID} />);
      const enable = await findAction('enable', 'pu-1');
      fetchWithAuth.mockResolvedValueOnce(ok({ data: { id: 'pu-1', status: 'active' } }));
      fetchWithAuth.mockResolvedValueOnce(ok({ data: [pat] }));
      fireEvent.click(enable);
      await findAction('disable', 'pu-1');
      expect(patches()).toHaveLength(1);
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('shows Reactivate (not Resend) for a disabled row, and Resend only for pending_setup', async () => {
    fetchWithAuth.mockResolvedValueOnce(ok({ data: [
      { id: 'pu-1', email: 'disabled@acme.example', name: 'D', status: 'disabled', effectiveStatus: 'disabled', lastLoginAt: null, invitedAt: null },
      { id: 'pu-2', email: 'pending@acme.example', name: null, status: 'invited', effectiveStatus: 'pending_setup', lastLoginAt: null, invitedAt: null }
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByText('disabled@acme.example')).toBeInTheDocument());

    expect(rowAction('enable', 'pu-1')!).toBeInTheDocument();
    expect(rowAction('resend', 'pu-1')).not.toBeInTheDocument();
    expect(rowAction('resend', 'pu-2')!).toBeInTheDocument();
  });

  it('invites a user through the API', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [] }))                                  // initial list
      .mockResolvedValueOnce(ok({ data: { id: 'pu-new', status: 'invited' }, emailSent: true })) // invite
      .mockResolvedValueOnce(ok({ data: [] }));                                 // reload
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('portal-users-invite-open'));
    fireEvent.change(screen.getByTestId('portal-users-invite-email'), { target: { value: 'new@acme.example' } });
    fireEvent.click(screen.getByTestId('portal-users-invite-submit'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
      `/orgs/organizations/${ORG_ID}/portal-users/invite`,
      expect.objectContaining({ method: 'POST' })
    ));
  });

  it('warns when the invite could not link a contact because several contacts share the address', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [] }))                                                                          // initial list
      .mockResolvedValueOnce(ok({ data: { id: 'pu-new', email: 'new@acme.example', status: 'invited', contactLink: 'ambiguous' }, emailSent: true })) // invite
      .mockResolvedValueOnce(ok({ data: [] }));                                                                         // reload
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('portal-users-invite-open'));
    fireEvent.change(screen.getByTestId('portal-users-invite-email'), { target: { value: 'new@acme.example' } });
    fireEvent.click(screen.getByTestId('portal-users-invite-submit'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('not see tickets') })
    ));
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it.each(['created', 'linked'] as const)(
    'does not warn when the invite contactLink is %s',
    async (contactLink) => {
      fetchWithAuth
        .mockResolvedValueOnce(ok({ data: [] }))
        .mockResolvedValueOnce(ok({ data: { id: 'pu-new', email: 'new@acme.example', status: 'invited', contactLink }, emailSent: true }))
        .mockResolvedValueOnce(ok({ data: [] }));
      render(<OrgPortalUsersEditor orgId={ORG_ID} />);
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTestId('portal-users-invite-open'));
      fireEvent.change(screen.getByTestId('portal-users-invite-email'), { target: { value: 'new@acme.example' } });
      fireEvent.click(screen.getByTestId('portal-users-invite-submit'));

      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
      expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    }
  );

  // sweep 2026-09-08 G5-4
  it('warns instead of claiming success when the API reports emailSent: false', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [] }))                                                                          // initial list
      .mockResolvedValueOnce(ok({ data: { id: 'pu-new', email: 'new@acme.example', status: 'invited' }, emailSent: false })) // invite
      .mockResolvedValueOnce(ok({ data: [] }));                                                                         // reload
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('portal-users-invite-open'));
    fireEvent.change(screen.getByTestId('portal-users-invite-email'), { target: { value: 'new@acme.example' } });
    fireEvent.click(screen.getByTestId('portal-users-invite-submit'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('could not be sent') })
    ));
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('guards the invite email client-side: an invalid address is refused, a valid one clears the reason', async () => {
    fetchWithAuth.mockResolvedValueOnce(ok({ data: [] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('portal-users-invite-open'));

    // No error before Send was pressed.
    expect(screen.queryByTestId('portal-users-invite-email-error')).not.toBeInTheDocument();

    // Malformed: refused with the reason.
    fireEvent.change(screen.getByTestId('portal-users-invite-email'), { target: { value: 'bad-portal-email' } });
    fireEvent.click(screen.getByTestId('portal-users-invite-submit'));
    expect(screen.getByTestId('portal-users-invite-email-error')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);

    // Valid: the reason is gone.
    fireEvent.change(screen.getByTestId('portal-users-invite-email'), { target: { value: 'new@acme.example' } });
    expect(screen.queryByTestId('portal-users-invite-email-error')).not.toBeInTheDocument();
  });

  it('confirms before removing a portal user, then issues the DELETE', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [
        { id: 'pu-1', email: 'gone@acme.example', name: 'G', status: 'active', effectiveStatus: 'active', lastLoginAt: null, invitedAt: null }
      ] }))                                    // initial list
      .mockResolvedValueOnce(ok({ data: {} })) // DELETE
      .mockResolvedValueOnce(ok({ data: [] })); // reload
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(screen.getByText('gone@acme.example')).toBeInTheDocument());

    // Clicking Remove opens a confirm dialog — it does NOT delete yet.
    await press('delete', 'pu-1');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/gone@acme.example/)).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1); // still just the initial list load

    // Confirming issues the org-scoped DELETE.
    fireEvent.click(screen.getByTestId('portal-user-delete-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
      `/orgs/organizations/${ORG_ID}/portal-users/pu-1`,
      expect.objectContaining({ method: 'DELETE' })
    ));
  });
});

// W8 (#11385, plan Task 10): directory-disabled sign-in methods, Restore and Remove.
describe('OrgPortalUsersEditor — directory deprovisioning', () => {
  const identity = (over: Record<string, unknown> = {}) => ({
    id: 'ident-1', provider: 'entra', disabledAt: '2026-11-14T10:00:00.000Z',
    disabledBlockers: ['entra_directory'], disabledReason: 'account_disabled', rearmSince: null, ...over,
  });
  const user = (over: Record<string, unknown> = {}) => ({
    id: 'pu-1', email: 'leaver@acme.example', name: 'Pat', status: 'disabled', effectiveStatus: 'disabled',
    disabledBy: 'directory', lastLoginAt: null, invitedAt: null, browserAccess: 'granted',
    identityProviders: ['entra'], identities: [identity()], ...over,
  });

  it('the users list badges a directory-disabled identity with its blockers and who disabled the account', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [
      user({ identities: [identity({ disabledBlockers: ['entra_directory', 'scim'] })] }),
      user({ id: 'pu-2', email: 'msp@acme.example', disabledBy: 'msp', identities: [] , identityProviders: [] }),
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    const badge = await screen.findByTestId('identity-directory-disabled-ident-1');
    expect(badge).toHaveTextContent('Microsoft sign-in disabled');
    expect(badge).toHaveTextContent('Microsoft directory');
    expect(badge).toHaveTextContent('SCIM provisioning');
    // The plain provider badge is not shown for a disabled method.
    expect(screen.queryByTestId('portal-user-badge-entra-pu-1')).toBeNull();
    expect(screen.getByTestId('portal-user-disabled-by-pu-1')).toHaveTextContent('Disabled by directory');
    expect(screen.getByTestId('portal-user-disabled-by-pu-2')).toHaveTextContent('Disabled by your team');
  });

  it('Restore posts reactivateAccount through runAction and reloads', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [user()] }))
      .mockResolvedValueOnce(ok({ data: { accountStatus: 'active', blockersCleared: ['entra_directory'] } }))
      .mockResolvedValueOnce(ok({ data: [user({ status: 'active', effectiveStatus: 'active', disabledBy: null, identities: [identity({ disabledAt: null, disabledBlockers: [], disabledReason: null })] })] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-user-identity-restore-ident-1'));
    const dialog = await screen.findByTestId('portal-user-restore-dialog');
    expect(dialog).toHaveTextContent('Microsoft directory');
    const reactivate = screen.getByTestId('portal-user-restore-reactivate') as HTMLInputElement;
    expect(reactivate.checked).toBe(true); // the directory disabled the account
    fireEvent.click(screen.getByTestId('portal-user-restore-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
    expect(fetchWithAuth.mock.calls[1][0]).toBe(`/orgs/organizations/${ORG_ID}/portal-users/pu-1/identities/ident-1/restore`);
    expect(fetchWithAuth.mock.calls[1][1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse(fetchWithAuth.mock.calls[1][1].body)).toEqual({ reactivateAccount: true, confirmMspDisabled: false });
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('restoring an msp-disabled account asks for the second confirmation', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [user({ disabledBy: 'msp' })] }))
      .mockResolvedValueOnce(ok({ data: { accountStatus: 'active', blockersCleared: ['entra_directory'] } }))
      .mockResolvedValueOnce(ok({ data: [user({ disabledBy: 'msp' })] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-user-identity-restore-ident-1'));
    await screen.findByTestId('portal-user-restore-dialog');
    const reactivate = screen.getByTestId('portal-user-restore-reactivate') as HTMLInputElement;
    expect(reactivate.checked).toBe(false); // an MSP disable is never undone by default
    fireEvent.click(reactivate);
    const confirmMsp = await screen.findByTestId('portal-user-restore-confirm-msp');
    expect(screen.getByTestId('portal-user-restore-dialog')).toHaveTextContent('Your team disabled this account');
    // Confirm stays blocked until the second confirmation is ticked.
    fireEvent.click(screen.getByTestId('portal-user-restore-confirm'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    fireEvent.click(confirmMsp);
    fireEvent.click(screen.getByTestId('portal-user-restore-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
    expect(JSON.parse(fetchWithAuth.mock.calls[1][1].body)).toEqual({ reactivateAccount: true, confirmMspDisabled: true });
  });

  it('Restore without re-enabling restores only the sign-in method', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [user()] }))
      .mockResolvedValueOnce(ok({ data: { accountStatus: 'disabled', blockersCleared: ['entra_directory'] } }))
      .mockResolvedValueOnce(ok({ data: [user()] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-user-identity-restore-ident-1'));
    fireEvent.click(await screen.findByTestId('portal-user-restore-reactivate'));
    fireEvent.click(screen.getByTestId('portal-user-restore-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
    expect(JSON.parse(fetchWithAuth.mock.calls[1][1].body)).toEqual({ reactivateAccount: false, confirmMspDisabled: false });
  });

  it('an active account restores the method without the re-enable choice', async () => {
    fetchWithAuth.mockResolvedValueOnce(ok({ data: [user({ status: 'active', effectiveStatus: 'active', disabledBy: null })] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-user-identity-restore-ident-1'));
    await screen.findByTestId('portal-user-restore-dialog');
    expect(screen.queryByTestId('portal-user-restore-reactivate')).toBeNull();
  });

  it('Remove is offered only for a directory blocker, confirms, then DELETEs the sign-in method', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [
        user(),
        user({ id: 'pu-2', email: 'scim@acme.example', identities: [identity({ id: 'ident-2', disabledBlockers: ['scim'], disabledReason: 'scim_deactivated' })] }),
      ] }))
      .mockResolvedValueOnce(ok({ data: { identityId: 'ident-1', provider: 'entra', blockers: ['entra_directory'] } }))
      .mockResolvedValueOnce(ok({ data: [] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await screen.findByTestId('portal-user-identity-remove-ident-1');
    expect(screen.queryByTestId('portal-user-identity-remove-ident-2')).toBeNull();
    fireEvent.click(screen.getByTestId('portal-user-identity-remove-ident-1'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByTestId('portal-user-identity-remove-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
      `/orgs/organizations/${ORG_ID}/portal-users/pu-1/identities/ident-1`,
      expect.objectContaining({ method: 'DELETE' }),
    ));
  });

  it('a refused restore says why in the question and keeps the row and the choice', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(ok({ data: [user()] }))
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Your team disabled this portal account. Confirm that you want to reactivate it.', code: 'PORTAL_ACCOUNT_MSP_DISABLED_CONFIRM' }) });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-user-identity-restore-ident-1'));
    fireEvent.click(await screen.findByTestId('portal-user-restore-reactivate'));
    fireEvent.click(screen.getByTestId('portal-user-restore-confirm'));
    const dialog = screen.getByTestId('portal-user-restore-dialog');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Your team disabled this portal account.');
    expect(showToastMock).not.toHaveBeenCalled();
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('portal-user-restore-reactivate')).not.toBeChecked();
    expect(screen.getByTestId('identity-directory-disabled-ident-1')).toBeInTheDocument();
  });

  describe.each([
    { what: 'removing a portal user', open: '', confirm: 'portal-user-delete-confirm' },
    { what: 'restoring a sign-in method', open: 'portal-user-identity-restore-ident-1', confirm: 'portal-user-restore-confirm' },
    { what: 'removing a sign-in method', open: 'portal-user-identity-remove-ident-1', confirm: 'portal-user-identity-remove-confirm' },
  ])('the question for $what', ({ open, confirm }) => {
    const refused = { ok: false, status: 409, json: async () => ({ error: 'Not possible right now.' }) };
    const openQuestion = async () => {
      if (open) fireEvent.click(await screen.findByTestId(open));
      else await press('delete', 'pu-1');
    };
    const ask = async () => {
      fetchWithAuth.mockResolvedValueOnce(ok({ data: [user()] }));
      render(<OrgPortalUsersEditor orgId={ORG_ID} />);
      await openQuestion();
      return screen.findByTestId(confirm);
    };

    it('stays open on a failure with the reason, and closes once a second try succeeds', async () => {
      await ask();
      fetchWithAuth.mockResolvedValueOnce(refused);
      fireEvent.click(screen.getByTestId(confirm));
      expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('Not possible right now.');
      expect(showToastMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('portal-users-table-row-pu-1')).toBeInTheDocument();

      fetchWithAuth.mockResolvedValueOnce(ok({ data: {} })).mockResolvedValueOnce(ok({ data: [] }));
      fireEvent.click(screen.getByTestId(confirm));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      await waitFor(() => expect(screen.queryByTestId('portal-users-table-row-pu-1')).toBeNull());
    });

    it('cannot be closed or sent again while the request runs', async () => {
      const button = await ask();
      fetchWithAuth.mockReturnValueOnce(new Promise(() => {}));
      fireEvent.click(button);
      await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
      fireEvent.click(button);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    });

    it('does not show the reason of an earlier try when it is opened again', async () => {
      await ask();
      fetchWithAuth.mockResolvedValueOnce(refused);
      fireEvent.click(screen.getByTestId(confirm));
      await screen.findByRole('alert');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await openQuestion();
      await screen.findByTestId(confirm);
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});

describe('OrgPortalUsersEditor: invitations say what was sent', () => {
  const pending = (id: string) => ({ id, email: `${id}@acme.example`, name: null, effectiveStatus: 'pending_setup', status: 'invited', lastLoginAt: null, browserAccess: 'full', identities: [] });
  const serve = (answer: unknown) => fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) =>
    Promise.resolve(init?.method === 'POST' ? ok(answer) : ok({ data: [pending('pu-a'), pending('pu-b')] })));

  it.each([
    [true, 'success', 'Invite resent'],
    [false, 'warning', 'The invitation email could not be sent.'],
  ])('Resend with emailSent %s answers with a %s', async (emailSent, type, message) => {
    serve({ data: { id: 'pu-a' }, emailSent });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await press('resend', 'pu-a');
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({ type, message }));
    expect(showToastMock).toHaveBeenCalledTimes(1);
  });

  it('Invite pending counts what was sent, failed and skipped', async () => {
    serve({ data: [
      { id: 'pu-a', emailSent: true },
      { id: 'pu-b', emailSent: false },
      { id: 'pu-c', emailSent: false, skipped: 'concurrent_change' },
    ] });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-users-bulk-invite'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({
      type: 'warning', message: 'Invitations sent: 1. Email not sent: 1. Skipped: 1.',
    }));
    expect(showToastMock).toHaveBeenCalledTimes(1);
  });

  it('Invite pending says success only when every email was sent', async () => {
    serve({ data: [{ id: 'pu-a', emailSent: true }, { id: 'pu-b', emailSent: true }] });
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.click(await screen.findByTestId('portal-users-bulk-invite'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Invited 2 pending user(s)' }));
  });
});

describe('OrgPortalUsersEditor: the shared list', () => {
  const person = (id: string, more: object = {}) => ({ id, email: `${id}@acme.example`, name: null, status: 'active', effectiveStatus: 'active', lastLoginAt: null, browserAccess: 'granted', ...more });

  it('finds people by email or name, and a copied link opens the same people on the same tab', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [person('a', { name: 'Ann Lee' }), person('b')] }));
    const first = render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    fireEvent.change(await screen.findByTestId('portal-users-search'), { target: { value: 'lee' } });
    expect(shownIds('portal-users')).toEqual(['a']);
    expect(window.location.hash).toBe('#portal&portal-users.q=lee');
    fireEvent.change(screen.getByTestId('portal-users-search'), { target: { value: 'B@ACME' } });
    expect(shownIds('portal-users')).toEqual(['b']);
    first.unmount();
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await waitFor(() => expect(shownIds('portal-users')).toEqual(['b']));
  });

  it('says that there is nobody yet', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    expect(await screen.findByTestId('portal-users-empty')).toHaveTextContent('No portal users yet.');
  });

  it('says that the list could not be read, and Retry reads it', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) }).mockResolvedValue(ok({ data: [person('a')] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    expect(await screen.findByTestId('portal-users-load-error')).toHaveTextContent('Portal users failed to load.');
    fireEvent.click(screen.getByTestId('portal-users-load-error-retry'));
    await waitFor(() => expect(shownIds('portal-users')).toEqual(['a']));
  });

  it.each([
    ['active', {}, null, ['disable', 'delete']],
    ['an add-in account', { browserAccess: 'none' }, 'grant-browser', ['disable', 'delete']],
    ['pending setup', { effectiveStatus: 'pending_setup' }, 'resend', ['disable', 'delete']],
    ['disabled', { effectiveStatus: 'disabled' }, 'enable', ['delete']],
  ] as const)('%s: one button at most, the rest in the menu', async (_what, more, button, menu) => {
    fetchWithAuth.mockResolvedValue(ok({ data: [person('a', more)] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await screen.findByTestId('portal-users-menu-a');
    expect(screen.queryAllByTestId(/^portal-users-inline-/).map((el) => el.getAttribute('data-testid'))).toEqual(button ? [`portal-users-inline-${button}-a`] : []);
    openMenu('portal-users-menu-a');
    expect(screen.getAllByRole('menuitem').map((el) => el.getAttribute('data-testid'))).toEqual(menu.map((id) => `portal-users-action-${id}-a`));
  });

  it('shows on a phone the person, the state and the last sign-in', async () => {
    one.table = false;
    fetchWithAuth.mockResolvedValue(ok({ data: [person('a', { name: 'Ann Lee', lastLoginAt: '2026-11-03T12:00:00Z' })] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    const card = await screen.findByTestId('portal-users-cards-card-a');
    for (const text of ['a@acme.example', 'Ann Lee', 'Active', new Date('2026-11-03T12:00:00Z').toLocaleDateString()]) expect(card).toHaveTextContent(text);
    expect(within(card).getByRole('button', { name: 'Actions for a@acme.example' })).toBeInTheDocument();
  });
});

describe('OrgPortalUsersEditor: the invitation with the keyboard', () => {
  const inviteButton = () => screen.findByTestId('portal-users-invite-open');
  const email = () => screen.getByTestId('portal-users-invite-email');
  const question = () => screen.queryByTestId('settings-discard-dialog');
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    (await inviteButton()).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(email()).toHaveFocus());
  };
  beforeEach(() => { fetchWithAuth.mockReset(); fetchWithAuth.mockResolvedValue(ok({ data: [] })); });

  it('opens with the focus in the first field, and Escape gives it back to the button', async () => {
    const user = userEvent.setup();
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await open(user);
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Invite user');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await inviteButton()).toHaveFocus();
  });

  it('asks before typed text is lost, for Escape and for Cancel, and starts empty after that', async () => {
    const user = userEvent.setup();
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await open(user);
    await user.tab();
    await user.keyboard('Visitor');
    expect(asksBeforeLeaving()).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(question()!.closest('[role="dialog"]')).toContainElement(document.activeElement as HTMLElement));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(question()).toBeNull());
    expect(screen.getByTestId('portal-users-invite-name')).toHaveValue('Visitor');

    screen.getByTestId('portal-users-invite-cancel').focus();
    await user.keyboard('{Enter}');
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('portal-users-invite-modal')).toBeNull());
    await waitFor(async () => expect(await inviteButton()).toHaveFocus());
    expect(asksBeforeLeaving()).toBe(false);
    await open(user);
    expect(screen.getByTestId('portal-users-invite-name')).toHaveValue('');
  });

  it('Send without a full address puts the focus in the field, with the reason tied to it', async () => {
    const user = userEvent.setup();
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await open(user);
    await user.keyboard('bad');
    expect(email()).not.toHaveAttribute('aria-invalid');
    screen.getByTestId('portal-users-invite-submit').focus();
    await user.keyboard('{Enter}');
    expect(email()).toHaveFocus();
    expect(email()).toHaveAttribute('aria-invalid', 'true');
    expect(email()).toHaveAccessibleDescription('Enter a valid email address');
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('Enter a valid email address');
    expect(fetchWithAuth.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('tells the page about typed text, and that there is none any more', async () => {
    const user = userEvent.setup();
    const onDirty = vi.fn();
    render(<OrgPortalUsersEditor orgId={ORG_ID} onDirty={onDirty} />);
    await open(user);
    expect(onDirty).not.toHaveBeenCalled();
    await user.keyboard('a');
    expect(onDirty).toHaveBeenLastCalledWith(true);
    await user.keyboard('{Backspace}');
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ['nobody is left to invite', async () => ok({ data: [] })],
    ['the list could not be read again', async () => ({ ok: false, status: 500, json: async () => ({}) })],
  ])('"Invite pending" keeps the focus, and gives it to "Invite user" when %s', async (_case, reread) => {
    const user = userEvent.setup();
    fetchWithAuth.mockResolvedValue(ok({ data: [
      { id: 'p', email: 'p@acme.example', name: null, status: 'active', effectiveStatus: 'pending_setup', lastLoginAt: null, invitedAt: null },
    ] }));
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    const bulk = await screen.findByTestId('portal-users-bulk-invite');
    let answer!: (value: unknown) => void;
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) =>
      (init?.method === 'POST' ? new Promise((resolve) => { answer = resolve; }) : reread()));
    bulk.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(bulk).toHaveFocus();
    expect(fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    answer(ok({ data: [{ emailSent: true }] }));
    await waitFor(() => expect(screen.queryByTestId('portal-users-bulk-invite')).toBeNull());
    expect(await inviteButton()).toHaveFocus();
  });

  it('a failed invitation keeps the window, the text and the focus; a sent one gives the focus back', async () => {
    const user = userEvent.setup();
    render(<OrgPortalUsersEditor orgId={ORG_ID} />);
    await open(user);
    await user.keyboard('new@acme.example');
    const send = screen.getByTestId('portal-users-invite-submit');
    send.focus();
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'down' }) });
    await user.keyboard('{Enter}');
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(send).not.toHaveAttribute('aria-disabled'));
    expect(send).toHaveFocus();
    expect(email()).toHaveValue('new@acme.example');

    fetchWithAuth.mockResolvedValueOnce(ok({ data: {}, emailSent: true }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('portal-users-invite-modal')).toBeNull());
    expect(question()).toBeNull();
    expect(await inviteButton()).toHaveFocus();
  });
});
