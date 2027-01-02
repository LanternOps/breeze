import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast, scopeRef } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
  scopeRef: { current: {} as Record<string, unknown> },
}));
const org = (orgId: string) => ({ ready: true, status: 'resolved', scope: 'org', orgId, org: null, error: null });

vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => scopeRef.current,
  getOrgScope: () => scopeRef.current,
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  useAuthStore: (sel: (s: { user: unknown }) => unknown) => sel({ user: {} }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', partnerId: 'p-1', orgId: null }) }));

import { useOrgStore, type Organization } from '../../stores/orgStore';
import SsoProvidersPage from './SsoProvidersPage';
import { leavingAsks } from '@/__tests__/leavingAsks';

type Init = { method?: string; body?: string };
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const row = (over: Record<string, unknown> = {}) => ({
  id: 'org-p', name: 'Contoso Okta', type: 'oidc', status: 'inactive', issuer: 'https://saved.example.com',
  autoProvision: true, enforceSSO: false, createdAt: '2026-01-01T12:00:00Z', ...over,
});
const details = (over: Record<string, unknown> = {}) => ({
  ...row(), clientId: 'client-1', scopes: 'openid', attributeMapping: { email: 'mail', name: 'cn' },
  defaultRoleId: null, allowedDomains: null, hasClientSecret: true, partnerId: null, ...over,
});
const ROLES = [
  { id: 'r-org', name: 'Customer Helpdesk', scope: 'organization', isSystem: false },
  { id: 'r-other', name: 'Customer Lead', scope: 'organization', isSystem: false },
  { id: 'r-partner', name: 'Team Lead', scope: 'partner', isSystem: false },
];
const PREFLIGHT = {
  totalActiveUsers: 2, unlinkedCount: 1, selfLockedOut: false, truncated: false, loginProvider: null,
  unlinked: [{ id: 'u', email: 'a@example.com', name: 'A', isSelf: false, hasPasskey: false }],
};
const DETAILS = 'GET /sso/providers/org-p';
const PATCH = 'PATCH /sso/providers/org-p';

let answers: Record<string, (init?: Init) => Response | Promise<Response>>;
const calls = (key: string) =>
  fetchWithAuth.mock.calls.filter(([url, init]) => `${(init as Init)?.method ?? 'GET'} ${url}` === key);
const sent = (key: string) => JSON.parse((calls(key)[0]![1] as Init).body!);
const pending = (key: string) => {
  let answer = (_: Response) => {};
  answers[key] = () => new Promise((resolve) => { answer = resolve; });
  return (body: unknown, status = 200) => act(async () => { answer(json(body, status)); });
};
const listed = (...ids: string[]) =>
  useOrgStore.setState({ organizations: ids.map((id) => ({ id, name: id })) as unknown as Organization[] });
const toasts = () => showToast.mock.calls.map(([toast]) => `${toast.type}: ${toast.message}`);

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockClear();
  scopeRef.current = org('org-1');
  listed('org-1', 'org-2');
  answers = {
    'GET /sso/providers': () => json({ data: [row()] }),
    [DETAILS]: () => json({ data: details() }),
    [PATCH]: () => json({ data: {} }),
    'GET /roles': () => json({ data: ROLES }),
  };
  fetchWithAuth.mockImplementation((url: string, init?: Init) =>
    Promise.resolve((answers[`${init?.method ?? 'GET'} ${url}`] ?? (() => json({ data: [] })))(init)));
});

const openEdit = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^Edit:/ }));
  return screen.findByRole('dialog', { name: 'Edit SSO Provider' });
};
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByTestId('provider-save'));
const roleSelect = () => screen.getByLabelText('Default role for new users');
const partnerWide = (over: Record<string, unknown> = {}) => {
  answers['GET /sso/providers'] = () => json({ data: [row({ partnerId: 'p-1', name: 'Team Login' })] });
  answers[DETAILS] = () => json({ data: details({ partnerId: 'p-1', name: 'Team Login', autoProvision: false, ...over }) });
};

describe('the lockout question', () => {
  it('has no tick when the answer for another provider takes its place', async () => {
    answers['GET /sso/providers'] = () => json({ data: [
      row({ status: 'active' }), row({ id: 'p-2', name: 'Second', enforceSSO: true }),
    ] });
    answers[DETAILS] = () => json({ data: details({ status: 'active' }) });
    let late = (_: Response) => {};
    answers['POST /sso/providers/enforcement-preflight'] = (init) => JSON.parse(init!.body!).providerId === 'p-2'
      ? new Promise((resolve) => { late = resolve; })
      : json({ data: PREFLIGHT });
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Activate:/ }));
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit:/ })[0]!);
    fireEvent.click(await screen.findByLabelText(/Enforce SSO-only login/));
    save();
    fireEvent.click(await screen.findByTestId('enforce-lockout-ack'));
    expect(screen.getByTestId('enforce-lockout-confirm')).not.toHaveAttribute('aria-disabled', 'true');
    await act(async () => { late(json({ data: { ...PREFLIGHT, totalActiveUsers: 7 } })); });
    expect(screen.getByTestId('enforce-lockout-modal')).toHaveTextContent('7');
    expect(screen.getByTestId('enforce-lockout-ack')).not.toBeChecked();
    expect(screen.getByTestId('enforce-lockout-confirm')).toHaveAttribute('aria-disabled', 'true');
  });

  const STATUS = 'POST /sso/providers/org-p/status';
  const confirmLockout = async () => {
    const tick = await screen.findByTestId<HTMLInputElement>('enforce-lockout-ack');
    // After a refusal it is still set.
    if (!tick.checked) fireEvent.click(tick);
    fireEvent.click(screen.getByTestId('enforce-lockout-confirm'));
  };
  const askActivate = async () => {
    answers['GET /sso/providers'] = () => json({ data: [row({ enforceSSO: true })] });
    answers['POST /sso/providers/enforcement-preflight'] = () => json({ data: PREFLIGHT });
    const view = render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Activate:/ }));
    return view;
  };

  it('stays until the activation is answered, and after a refusal, which can be tried again', async () => {
    await askActivate();
    const answer = pending(STATUS);
    await confirmLockout();
    // Nothing closes it, or sends it twice, while it is being sent.
    fireEvent.click(screen.getByTestId('enforce-lockout-confirm'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('enforce-lockout-modal')).toBeInTheDocument();
    expect(calls(STATUS)).toHaveLength(1);
    expect(screen.getByTestId('enforce-lockout-confirm')).toHaveAttribute('aria-busy', 'true');

    await answer({ error: 'down' }, 500);
    expect(toasts()).toEqual(['error: down']);
    expect(screen.getByTestId('enforce-lockout-modal')).toBeInTheDocument();
    expect(screen.getByTestId('enforce-lockout-ack')).toBeChecked();
    expect(screen.getByTestId('enforce-lockout-confirm')).not.toHaveAttribute('aria-busy', 'true');

    const second = pending(STATUS);
    await confirmLockout();
    expect(calls(STATUS)).toHaveLength(2);
    await second({ data: {} });
    expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
  });

  it('can be closed after a refusal', async () => {
    await askActivate();
    answers[STATUS] = () => json({ error: 'down' }, 500);
    await confirmLockout();
    await waitFor(() => expect(toasts()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
  });

  it('stays over the form when the save is refused, and both go when it is saved', async () => {
    answers['GET /sso/providers'] = () => json({ data: [row({ status: 'active' })] });
    answers[DETAILS] = () => json({ data: details({ status: 'active' }) });
    answers['POST /sso/providers/enforcement-preflight'] = () => json({ data: PREFLIGHT });
    render(<SsoProvidersPage />);
    await openEdit();
    fireEvent.click(screen.getByLabelText(/Enforce SSO-only login/));
    save();
    const answer = pending(PATCH);
    await confirmLockout();
    await answer({ error: 'down' }, 500);
    expect(screen.getByTestId('enforce-lockout-modal')).toBeInTheDocument();
    answers[PATCH] = () => json({ data: {} });
    await confirmLockout();
    await waitFor(() => expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('starts no second activation while one is being checked', async () => {
    answers['GET /sso/providers'] = () => json({ data: [row({ enforceSSO: true }), row({ id: 'p-2', name: 'Second', enforceSSO: true })] });
    const answer = pending('POST /sso/providers/enforcement-preflight');
    render(<SsoProvidersPage />);
    const [first, second] = await screen.findAllByRole('button', { name: /^Activate:/ });
    fireEvent.click(first!);
    fireEvent.click(second!);
    expect(calls('POST /sso/providers/enforcement-preflight')).toHaveLength(1);
    expect(second).toHaveAttribute('aria-disabled', 'true');
    await answer({ data: PREFLIGHT });
    fireEvent.click(await screen.findByTestId('enforce-lockout-ack'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(second).toHaveAttribute('aria-disabled', 'false'));
  });
});

describe('saving a provider', () => {
  it('sends nothing when nothing was changed, and says so', async () => {
    answers[DETAILS] = () => json({ data: details({ scopes: '', defaultRoleId: 'r-org' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    await screen.findByRole('option', { name: 'Customer Helpdesk' });
    save();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(PATCH)).toHaveLength(0);
    expect(toasts()).toEqual([expect.stringMatching(/^info: .*nothing/i)]);
  });

  it('sends only what was changed', async () => {
    answers[DETAILS] = () => json({ data: details({ scopes: '', defaultRoleId: 'r-org' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    await screen.findByRole('option', { name: 'Customer Helpdesk' });
    type('Provider name', 'Renamed');
    save();
    await waitFor(() => expect(calls(PATCH)).toHaveLength(1));
    expect(sent(PATCH)).toEqual({ name: 'Renamed' });
  });

  it('keeps the stored mapping and adds only the name that was typed', async () => {
    render(<SsoProvidersPage />);
    await openEdit();
    type(/^Groups attribute/, 'groups');
    save();
    await waitFor(() => expect(calls(PATCH)).toHaveLength(1));
    expect(sent(PATCH)).toEqual({ attributeMapping: { email: 'mail', name: 'cn', groups: 'groups' } });
  });

  it('takes a name that was emptied out of the mapping', async () => {
    answers[DETAILS] = () => json({ data: details({ attributeMapping: { email: 'mail', name: 'cn', groups: 'groups' } }) });
    render(<SsoProvidersPage />);
    await openEdit();
    type(/^Groups attribute/, '');
    save();
    await waitFor(() => expect(calls(PATCH)).toHaveLength(1));
    expect(sent(PATCH)).toEqual({ attributeMapping: { email: 'mail', name: 'cn' } });
  });

  it('sends a role that was changed', async () => {
    answers[DETAILS] = () => json({ data: details({ defaultRoleId: 'r-org' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    await screen.findByRole('option', { name: 'Customer Lead' });
    fireEvent.change(roleSelect(), { target: { value: 'r-other' } });
    expect(screen.queryByTestId('sso-renew-role')).toBeNull();
    save();
    await waitFor(() => expect(calls(PATCH)).toHaveLength(1));
    expect(sent(PATCH)).toEqual({ defaultRoleId: 'r-other' });
  });

  it('saves the same role again only when the person chooses it', async () => {
    answers[DETAILS] = () => json({ data: details({ defaultRoleId: 'r-org' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    const renew = await screen.findByRole('checkbox', { name: /save this role again/i });
    expect(renew).not.toBeChecked();
    expect(screen.getByTestId('sso-renew-role')).toHaveTextContent(/administrator who saved the role last/i);
    fireEvent.click(renew);
    save();
    await waitFor(() => expect(calls(PATCH)).toHaveLength(1));
    expect(sent(PATCH)).toEqual({ defaultRoleId: 'r-org' });
  });
});

describe('a partner-wide provider', () => {
  it('says that a stored role is gone, and that nobody can sign in', async () => {
    partnerWide({ defaultRoleId: 'r-gone' });
    render(<SsoProvidersPage />);
    await openEdit();
    expect(await screen.findByTestId('sso-stored-role-refused')).toHaveTextContent(/does not exist.*nobody can sign in/i);
    expect(screen.getByRole('option', { name: /not found/i })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /could not be read/i })).toBeNull();
  });

  it('does not judge the role when the answer holds no list of roles', async () => {
    partnerWide({ defaultRoleId: 'r-gone' });
    answers['GET /roles'] = () => json({});
    render(<SsoProvidersPage />);
    await openEdit();
    expect(screen.getByRole('option', { name: /could not be read/i })).toBeInTheDocument();
    expect(screen.queryByTestId('sso-stored-role-refused')).toBeNull();
  });

  it('says that a stored automatic creation of accounts has no effect, and only when it is stored', async () => {
    partnerWide({ autoProvision: true });
    const { unmount } = render(<SsoProvidersPage />);
    await openEdit();
    expect(screen.getByTestId('sso-stored-auto-provision')).toHaveTextContent(/saved as on.*no effect/i);
    unmount();
    partnerWide();
    render(<SsoProvidersPage />);
    await openEdit();
    expect(screen.queryByTestId('sso-stored-auto-provision')).toBeNull();
  });
});

describe('a write that ends after another organization was selected', () => {
  const switchOrg = (rerender: (ui: React.ReactElement) => void) => {
    answers['GET /sso/providers'] = () => json({ data: [row({ id: 'org-2-p', name: 'Fabrikam Entra' })] });
    scopeRef.current = org('org-2');
    rerender(<SsoProvidersPage />);
  };
  const startDelete = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /^Delete:/ }));
    fireEvent.click(await screen.findByTestId('sso-delete-confirm'));
    await waitFor(() => expect(calls('DELETE /sso/providers/org-p')).toHaveLength(1));
  };

  it('names the deleted provider, and shows the list of the selected organization', async () => {
    const answer = pending('DELETE /sso/providers/org-p');
    const { rerender } = render(<SsoProvidersPage />);
    await startDelete();
    switchOrg(rerender);
    await screen.findByText('Fabrikam Entra');
    await answer({ success: true });
    expect(toasts()).toEqual([expect.stringMatching(/^success: .*Contoso Okta.*deleted/)]);
    expect(screen.getByText('Fabrikam Entra')).toBeInTheDocument();
  });

  it('names the provider of a refused deletion', async () => {
    const answer = pending('DELETE /sso/providers/org-p');
    const { rerender } = render(<SsoProvidersPage />);
    await startDelete();
    switchOrg(rerender);
    await answer({ error: 'Access denied' }, 403);
    expect(toasts()).toEqual([expect.stringMatching(/^error: .*Contoso Okta.*Access denied/)]);
  });

  it('asks nothing about a provider that was just saved, while the list is read again', async () => {
    render(<SsoProvidersPage />);
    await openEdit();
    type('Provider name', 'Contoso New');
    await waitFor(() => expect(leavingAsks()).toBe(true));
    const list = pending('GET /sso/providers');
    save();
    await waitFor(() => expect(calls('GET /sso/providers')).toHaveLength(2));
    await act(async () => {});
    expect(leavingAsks()).toBe(false);
    await list({ data: [row()] });
  });

  it('names the saved provider, and leaves the save of the next form alone', async () => {
    const answer = pending(PATCH);
    const { rerender } = render(<SsoProvidersPage />);
    await openEdit();
    type('Provider name', 'Contoso New');
    save();
    await waitFor(() => expect(calls(PATCH)).toHaveLength(1));
    switchOrg(rerender);
    await screen.findByText('Fabrikam Entra');
    answers['GET /sso/providers/org-2-p'] = () => json({ data: details({ id: 'org-2-p', name: 'Fabrikam Entra' }) });
    await openEdit();
    expect(screen.getByTestId('provider-save')).toBeEnabled();
    const second = pending('PATCH /sso/providers/org-2-p');
    type('Provider name', 'Fabrikam 2');
    save();
    await waitFor(() => expect(calls('PATCH /sso/providers/org-2-p')).toHaveLength(1));
    await answer({ data: {} });
    expect(toasts()).toEqual([expect.stringMatching(/^success: .*Contoso New.*updated/)]);
    expect(screen.getByTestId('provider-save')).toHaveAttribute('aria-disabled', 'true');
    await second({ data: {} });
  });

  it('names the provider of a failed activation', async () => {
    const answer = pending('POST /sso/providers/org-p/status');
    const { rerender } = render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Activate:/ }));
    await waitFor(() => expect(calls('POST /sso/providers/org-p/status')).toHaveLength(1));
    switchOrg(rerender);
    await answer({ error: 'Provider not found' }, 404);
    expect(toasts()).toEqual([expect.stringMatching(/^error: .*Contoso Okta.*Provider not found/)]);
  });

  it('does not ask for a confirmation that cannot be given any more', async () => {
    const answer = pending('POST /sso/providers/org-p/status');
    const { rerender } = render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Activate:/ }));
    await waitFor(() => expect(calls('POST /sso/providers/org-p/status')).toHaveLength(1));
    switchOrg(rerender);
    await answer({ error: 'x', code: 'sso_enforcement_lockout_confirmation_required', preflight: PREFLIGHT }, 409);
    expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
    expect(toasts()).toEqual(['error: Failed to update the status of provider “Contoso Okta”']);
  });

  it('does not show a list that was asked for the former organization', async () => {
    render(<SsoProvidersPage />);
    await screen.findByText('Contoso Okta');
    const answer = pending('GET /sso/providers');
    answers['POST /sso/providers/org-p/status'] = () => json({ data: {} });
    fireEvent.click(screen.getByRole('button', { name: /^Activate:/ }));
    await waitFor(() => expect(calls('GET /sso/providers')).toHaveLength(2));
    // The selection has changed, the page has not been drawn with it yet.
    scopeRef.current = org('org-2');
    await answer({ data: [row({ name: 'Late Contoso' })] });
    expect(screen.queryByText('Late Contoso')).toBeNull();
  });
});

describe('the organization disappears while a form is open', () => {
  const lose = (rerender: (ui: React.ReactElement) => void) => {
    listed('org-2');
    scopeRef.current = org('org-2');
    rerender(<SsoProvidersPage />);
  };

  it('keeps what was typed, says why it cannot be saved, and saves nothing', async () => {
    const { rerender } = render(<SsoProvidersPage />);
    await openEdit();
    type('Provider name', 'Typed');
    lose(rerender);
    expect(await screen.findByTestId('sso-form-organization-gone')).toHaveTextContent(/no longer available.*cannot be saved/i);
    expect(screen.getByLabelText('Provider name')).toHaveValue('Typed');
    expect(screen.getByTestId('provider-save')).toBeDisabled();
    fireEvent.submit(screen.getByTestId('provider-save').closest('form')!);
    await act(async () => { await Promise.resolve(); });
    expect(calls(PATCH)).toHaveLength(0);

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await screen.findByRole('dialog', { name: 'Add SSO Provider' });
    expect(screen.queryByTestId('sso-form-organization-gone')).toBeNull();
  });

  it('does not create a new provider in the other organization', async () => {
    const { rerender } = render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    await screen.findByRole('dialog', { name: 'Add SSO Provider' });
    type('Provider name', 'Typed');
    lose(rerender);
    expect(await screen.findByTestId('sso-form-organization-gone')).toBeInTheDocument();
    fireEvent.submit(screen.getByTestId('provider-save').closest('form')!);
    await act(async () => { await Promise.resolve(); });
    expect(calls('POST /sso/providers')).toHaveLength(0);
  });

  it('leaves the form of a partner-wide provider usable', async () => {
    partnerWide();
    const { rerender } = render(<SsoProvidersPage />);
    await openEdit();
    type('Provider name', 'Typed');
    lose(rerender);
    expect(screen.getByLabelText('Provider name')).toHaveValue('Typed');
    expect(screen.queryByTestId('sso-form-organization-gone')).toBeNull();
    save();
    await waitFor(() => expect(calls(PATCH)).toHaveLength(1));
  });
});

describe('Test Connection', () => {
  const discovery = { issuer: 'https://new.example.com', authorizationEndpoint: 'a', tokenEndpoint: 't', userInfoEndpoint: 'u' };
  const test = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Test Connection' }));
    return screen.findByTestId('sso-test-result');
  };

  it('names the issuer that somebody else saved since the form was opened', async () => {
    answers['POST /sso/providers/org-p/test'] = () => json({ success: true, discovery });
    render(<SsoProvidersPage />);
    await openEdit();
    answers[DETAILS] = () => json({ data: details({ issuer: 'https://new.example.com' }) });
    const result = await test();
    expect(result).toHaveTextContent('Saved issuer URL when the test started: https://new.example.com');
    expect(result).not.toHaveTextContent('https://saved.example.com');
    expect(within(result).queryByTestId('sso-test-other-issuer')).toBeNull();
  });

  it('names no saved issuer when it could not be read', async () => {
    answers['POST /sso/providers/org-p/test'] = () => json({ success: true, discovery });
    render(<SsoProvidersPage />);
    await openEdit();
    answers[DETAILS] = () => json({ error: 'no' }, 500);
    const result = await test();
    expect(result).toHaveTextContent('Issuer reached');
    expect(result).not.toHaveTextContent(/when the test started|saved\.example\.com/);
  });
});
