import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast, scopeRef, claims } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
  scopeRef: { current: {} as Record<string, unknown> },
  claims: { current: {} as Record<string, unknown> },
}));
const org = (orgId: string) => ({ ready: true, status: 'resolved', scope: 'org', orgId, org: null, error: null });
const ALL = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };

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
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => claims.current }));

import { useOrgStore, type Organization } from '../../stores/orgStore';
import SsoProvidersPage from './SsoProvidersPage';

type Init = { method?: string; body?: string };
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

const row = (over: Record<string, unknown>) => ({
  id: 'org-p', name: 'Contoso Okta', type: 'oidc', status: 'inactive', issuer: 'https://saved.example.com',
  autoProvision: true, enforceSSO: false, createdAt: '2026-01-01T12:00:00Z', ...over,
});
const details = (over: Record<string, unknown> = {}) => ({
  ...row({}), clientId: 'client-1', scopes: 'openid', attributeMapping: { email: 'email', name: 'name' },
  defaultRoleId: null, allowedDomains: null, hasClientSecret: true, partnerId: null,
  callback: {
    redirectUriMode: 'shared', providerCallbackUrl: 'https://b.example/cb/1',
    sharedCallbackUrl: 'https://b.example/cb', sharedCallbackCutoff: null,
  },
  ...over,
});
const DISCOVERY = {
  issuer: 'https://saved.example.com', authorizationEndpoint: 'https://saved.example.com/a',
  tokenEndpoint: 'https://saved.example.com/t', userInfoEndpoint: 'https://saved.example.com/u',
};
const ROLES = [
  { id: 'r-org', name: 'Customer Helpdesk', scope: 'organization', isSystem: false },
  { id: 'r-partner', name: 'Team Lead', scope: 'partner', isSystem: false },
  { id: 'r-system', name: 'Org Admin', scope: 'organization', isSystem: true },
];

/** Answers by `METHOD path`; what is not named is an empty list. */
let answers: Record<string, () => Response | Promise<Response>>;
const calls = (method: string, path: string) =>
  fetchWithAuth.mock.calls.filter(([url, init]) => url === path && ((init as Init)?.method ?? 'GET') === method);
const sentBody = (method: string, path: string) => JSON.parse((calls(method, path)[0]![1] as Init).body!);

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockClear();
  scopeRef.current = org('org-1');
  useOrgStore.setState({ organizations: ['org-1', 'org-2'].map((id) => ({ id, name: id })) as unknown as Organization[] });
  claims.current = { scope: 'partner', partnerId: 'p-1', orgId: null };
  answers = {
    'GET /sso/providers': () => json({ data: [row({})] }),
    'GET /sso/providers?scope=partner': () => json({ data: [] }),
    'GET /sso/providers/org-p': () => json({ data: details() }),
    'GET /roles': () => json({ data: ROLES }),
  };
  fetchWithAuth.mockImplementation((url: string, init?: Init) =>
    Promise.resolve((answers[`${init?.method ?? 'GET'} ${url}`] ?? (() => json({ data: [] })))()));
});

const openEdit = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^Edit:/ }));
  return screen.findByRole('dialog', { name: 'Edit SSO Provider' });
};
const typeName = (value: string) => fireEvent.change(screen.getByLabelText('Provider name'), { target: { value } });

describe('all organizations selected', () => {
  beforeEach(() => { scopeRef.current = ALL; });

  it('says that the providers of customers are not shown, and does not say that there are none', async () => {
    render(<SsoProvidersPage />);
    expect(await screen.findByTestId('sso-customers-not-shown')).toHaveTextContent(/select an organization/i);
    expect(screen.getByText('No partner-wide providers')).toBeInTheDocument();
    expect(screen.queryByText('No SSO providers configured')).toBeNull();
  });

  it('says it above the partner-wide providers too', async () => {
    answers['GET /sso/providers?scope=partner'] = () => json({ data: [row({ id: 'pp', name: 'Team Login', partnerId: 'p-1' })] });
    render(<SsoProvidersPage />);
    await screen.findByText('Team Login');
    expect(screen.getByTestId('sso-customers-not-shown')).toBeInTheDocument();
  });

  it('says nothing of the kind for one organization', async () => {
    scopeRef.current = org('org-1');
    render(<SsoProvidersPage />);
    await screen.findByText('Contoso Okta');
    expect(screen.queryByTestId('sso-customers-not-shown')).toBeNull();
  });
});

describe('the list of organizations could not be read', () => {
  it('shows the failure, does not claim that all are selected, and does not offer the owner that would be refused', async () => {
    scopeRef.current = { ready: false, status: 'error', scope: null, orgId: null, org: null, error: 'down' };
    answers['GET /sso/providers'] = () => json({ error: 'Organization ID required' }, 400);
    render(<SsoProvidersPage />);
    expect(await screen.findByTestId('sso-providers-error')).toBeInTheDocument();
    expect(screen.queryByTestId('sso-customers-not-shown')).toBeNull();
    const fetchOrganizations = vi.fn(async () => {});
    useOrgStore.setState({ fetchOrganizations });
    fireEvent.click(within(screen.getByTestId('sso-providers-error')).getByRole('button'));
    expect(fetchOrganizations).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    expect(await screen.findByTestId('sso-provider-owner-org')).toBeDisabled();
  });
});

describe('another organization is selected', () => {
  it('drops the late answer of the former one and closes its windows', async () => {
    let late = (_: Response) => {};
    answers['GET /sso/providers'] = () => new Promise((resolve) => { late = resolve; });
    const { rerender } = render(<SsoProvidersPage />);
    await waitFor(() => expect(calls('GET', '/sso/providers')).toHaveLength(1));

    answers['GET /sso/providers'] = () => json({ data: [row({ id: 'org-2-p', name: 'Fabrikam Entra' })] });
    scopeRef.current = org('org-2');
    rerender(<SsoProvidersPage />);
    await screen.findByText('Fabrikam Entra');
    await act(async () => { late(json({ data: [row({})] })); });
    expect(screen.getByText('Fabrikam Entra')).toBeInTheDocument();
    expect(screen.queryByText('Contoso Okta')).toBeNull();
  });

  it('closes a form of the former organization', async () => {
    const { rerender } = render(<SsoProvidersPage />);
    await openEdit();
    scopeRef.current = org('org-2');
    rerender(<SsoProvidersPage />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('an answer that arrives after another organization was selected', () => {
  const PREFLIGHT = {
    totalActiveUsers: 2, unlinkedCount: 1, selfLockedOut: false, truncated: false, loginProvider: null,
    unlinked: [{ id: 'u', email: 'a@example.com', name: 'A', isSelf: false, hasPasskey: false }],
  };
  const pending = (key: string) => {
    let answer = (_: Response) => {};
    answers[key] = () => new Promise((resolve) => { answer = resolve; });
    return (body: unknown) => act(async () => { answer(json(body)); });
  };
  const switchOrg = (rerender: (ui: React.ReactElement) => void) => {
    scopeRef.current = org('org-2');
    rerender(<SsoProvidersPage />);
  };

  it('of the question who loses sign-in opens nothing and saves nothing', async () => {
    answers['GET /sso/providers/org-p'] = () => json({ data: details({ status: 'active' }) });
    const answer = pending('POST /sso/providers/enforcement-preflight');
    const { rerender } = render(<SsoProvidersPage />);
    await openEdit();
    fireEvent.click(screen.getByLabelText(/Enforce SSO-only login/));
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls('POST', '/sso/providers/enforcement-preflight')).toHaveLength(1));
    switchOrg(rerender);
    await answer({ data: PREFLIGHT });
    expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
    expect(calls('POST', '/sso/providers')).toHaveLength(0);
    expect(calls('PATCH', '/sso/providers/org-p')).toHaveLength(0);
  });

  it('of an activation opens nothing and activates nothing', async () => {
    answers['GET /sso/providers'] = () => json({ data: [row({ enforceSSO: true })] });
    const answer = pending('POST /sso/providers/enforcement-preflight');
    const { rerender } = render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Activate:/ }));
    await waitFor(() => expect(calls('POST', '/sso/providers/enforcement-preflight')).toHaveLength(1));
    switchOrg(rerender);
    await answer({ data: { ...PREFLIGHT, unlinkedCount: 0, unlinked: [] } });
    expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
    expect(calls('POST', '/sso/providers/org-p/status')).toHaveLength(0);
  });

  it('of a save does not close the form that was opened since', async () => {
    const answer = pending('PATCH /sso/providers/org-p');
    const { rerender } = render(<SsoProvidersPage />);
    await openEdit();
    typeName('Typed');
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls('PATCH', '/sso/providers/org-p')).toHaveLength(1));
    switchOrg(rerender);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await screen.findByRole('dialog', { name: 'Add SSO Provider' });
    await answer({ data: {} });
    expect(screen.getByRole('dialog', { name: 'Add SSO Provider' })).toBeInTheDocument();
  });
});

describe('a partner-wide provider', () => {
  beforeEach(() => {
    answers['GET /sso/providers'] = () => json({ data: [] });
    answers['GET /sso/providers?scope=partner'] = () => json({ data: [row({ id: 'pp', name: 'Team Login', partnerId: 'p-1' })] });
    answers['GET /sso/providers/pp'] = () => json({ data: details({ id: 'pp', name: 'Team Login', partnerId: 'p-1' }) });
    answers['PATCH /sso/providers/pp'] = () => json({ data: {} });
    answers['POST /sso/providers'] = () => json({ data: {} }, 201);
  });

  it('offers no accounts and no default role, says that people are invited, and sends neither', async () => {
    render(<SsoProvidersPage />);
    await openEdit();
    expect(screen.queryByLabelText(/Auto-provision users/)).toBeNull();
    expect(screen.queryByLabelText('Default role for new users')).toBeNull();
    expect(screen.getByTestId('sso-partner-invite-note')).toHaveTextContent(/invite/i);

    typeName('Team Login 2');
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls('PATCH', '/sso/providers/pp')).toHaveLength(1));
    const body = sentBody('PATCH', '/sso/providers/pp');
    expect(body.name).toBe('Team Login 2');
    expect(body).not.toHaveProperty('autoProvision');
    expect(body).not.toHaveProperty('defaultRoleId');
  });

  it('never sends the role that was picked for a customer before the owner was changed', async () => {
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    typeName('New');
    fireEvent.change(await screen.findByLabelText('Default role for new users'), { target: { value: 'r-org' } });
    fireEvent.click(screen.getByTestId('sso-provider-owner-partner'));
    expect(screen.queryByLabelText('Default role for new users')).toBeNull();
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls('POST', '/sso/providers')).toHaveLength(1));
    const body = sentBody('POST', '/sso/providers');
    expect(body.ownerScope).toBe('partner');
    expect(body).not.toHaveProperty('defaultRoleId');
    expect(body).not.toHaveProperty('autoProvision');
  });

  it('shows a stored default role by its name, offers no role of a customer, and lets it be removed', async () => {
    answers['GET /sso/providers/pp'] = () => json({ data: details({ id: 'pp', partnerId: 'p-1', defaultRoleId: 'r-partner' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    const select = await screen.findByLabelText('Default role for new users') as HTMLSelectElement;
    expect(select).toHaveValue('r-partner');
    await waitFor(() => expect([...select.options].map((o) => o.text)).toEqual(['No default role', 'Team Lead']));

    fireEvent.change(select, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls('PATCH', '/sso/providers/pp')).toHaveLength(1));
    expect(sentBody('PATCH', '/sso/providers/pp').defaultRoleId).toBe('');
  });
});

describe('a stored role that the server refuses', () => {
  it('of a partner-wide provider: says that nobody can sign in until it is removed', async () => {
    answers['GET /sso/providers'] = () => json({ data: [row({ id: 'pp', name: 'Team Login', partnerId: 'p-1' })] });
    answers['GET /sso/providers/pp'] = () => json({ data: details({ id: 'pp', partnerId: 'p-1', defaultRoleId: 'r-system' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    expect(await screen.findByTestId('sso-stored-role-refused')).toHaveTextContent(/nobody can sign in.*remove/i);
    expect(screen.queryByText(/nobody receives it/i)).toBeNull();
  });

  it('of a customer: says that nobody can sign in until another one is chosen', async () => {
    answers['GET /sso/providers/org-p'] = () => json({ data: details({ defaultRoleId: 'r-system' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    expect(await screen.findByTestId('sso-stored-role-refused')).toHaveTextContent(/nobody can sign in/i);
  });
});

describe('the default role of a customer provider', () => {
  it('offers only custom roles of the customer, with the stored one chosen', async () => {
    answers['GET /sso/providers/org-p'] = () => json({ data: details({ defaultRoleId: 'r-org' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    const select = screen.getByLabelText('Default role for new users') as HTMLSelectElement;
    expect(select).toHaveValue('r-org');
    await waitFor(() => expect([...select.options].map((o) => o.text)).toEqual(['Select a role...', 'Customer Helpdesk']));
    expect(select).toHaveValue('r-org');
  });

  it('keeps the stored role chosen when the roles arrive after the form was opened', async () => {
    let answer = (_: Response) => {};
    answers['GET /roles'] = () => new Promise((resolve) => { answer = resolve; });
    answers['GET /sso/providers/org-p'] = () => json({ data: details({ defaultRoleId: 'r-org' }) });
    render(<SsoProvidersPage />);
    await openEdit();
    const select = screen.getByLabelText('Default role for new users') as HTMLSelectElement;
    expect(select).toHaveValue('r-org');
    await act(async () => { answer(json({ data: [{ id: 'r-a', name: 'Another', scope: 'organization', isSystem: false }, ...ROLES] })); });
    expect(await screen.findByRole('option', { name: 'Customer Helpdesk' })).toBeInTheDocument();
    expect(select).toHaveValue('r-org');
  });

  it('keeps a stored role that is not accepted any more in the list, says so, and saves the rest', async () => {
    answers['GET /sso/providers/org-p'] = () => json({ data: details({ defaultRoleId: 'r-system' }) });
    answers['PATCH /sso/providers/org-p'] = () => json({ data: {} });
    render(<SsoProvidersPage />);
    await openEdit();
    const select = screen.getByLabelText('Default role for new users') as HTMLSelectElement;
    expect(select).toHaveValue('r-system');
    expect(await screen.findByRole('option', { name: 'Org Admin' })).toBeInTheDocument();
    expect(await screen.findByTestId('sso-stored-role-refused')).toBeInTheDocument();
    typeName('Renamed');
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls('PATCH', '/sso/providers/org-p')).toHaveLength(1));
    expect(sentBody('PATCH', '/sso/providers/org-p')).not.toHaveProperty('defaultRoleId');
  });

  it('does not lose the stored role, nor judge it, when the roles cannot be read', async () => {
    answers['GET /sso/providers/org-p'] = () => json({ data: details({ defaultRoleId: 'r-org' }) });
    answers['GET /roles'] = () => json({ error: 'no' }, 403);
    render(<SsoProvidersPage />);
    await openEdit();
    expect(screen.getByLabelText('Default role for new users')).toHaveValue('r-org');
    expect(screen.getByRole('option', { name: /name could not be read/i })).toBeInTheDocument();
    expect(screen.queryByTestId('sso-stored-role-refused')).toBeNull();
  });
});

describe('Test Connection', () => {
  it('keeps what was typed, shows the result in the form and says that it tried the saved issuer', async () => {
    answers['POST /sso/providers/org-p/test'] = () => json({ success: true, message: 'Provider configuration is valid', discovery: DISCOVERY });
    render(<SsoProvidersPage />);
    const dialog = await openEdit();
    fireEvent.change(screen.getByLabelText('Issuer URL'), { target: { value: 'https://typed.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));

    const result = await within(dialog).findByTestId('sso-test-result');
    expect(result).toHaveTextContent('https://saved.example.com');
    expect(within(result).getByTestId('sso-test-unsaved')).toHaveTextContent(/unsaved changes were not tried/i);
    expect(screen.getByLabelText('Issuer URL')).toHaveValue('https://typed.example.com');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('says what the test proves and what it does not', async () => {
    answers['POST /sso/providers/org-p/test'] = () => json({ success: true, message: 'Provider configuration is valid', discovery: DISCOVERY });
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Test:/ }));
    const result = await screen.findByTestId('sso-test-result');
    expect(result).toHaveTextContent('Issuer reached');
    expect(result).toHaveTextContent(/client ID, the client secret and the redirect URI were not tried/i);
    expect(result).not.toHaveTextContent(/configuration is valid|successful/i);
    expect(within(result).queryByTestId('sso-test-unsaved')).toBeNull();
  });

  it('names the saved issuer, and says so when the document names another one', async () => {
    answers['POST /sso/providers/org-p/test'] = () => json({ success: true, discovery: { ...DISCOVERY, issuer: 'https://saved.example.com/' } });
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Test:/ }));
    const result = await screen.findByTestId('sso-test-result');
    expect(result).toHaveTextContent('Saved issuer URL when the test started: https://saved.example.com');
    expect(within(result).getByTestId('sso-test-other-issuer')).toHaveTextContent('https://saved.example.com/');
    expect(within(result).getByTestId('sso-test-other-issuer')).toHaveTextContent(/exactly the same/i);
  });

  it('does not call it reached when no issuer URL is saved and nothing was read', async () => {
    answers['GET /sso/providers'] = () => json({ data: [row({ issuer: null })] });
    answers['POST /sso/providers/org-p/test'] = () => json({ success: true, message: 'Provider configuration appears valid' });
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Test:/ }));
    const result = await screen.findByTestId('sso-test-result');
    expect(result).toHaveTextContent('Nothing was tested');
    expect(result).not.toHaveTextContent(/reached|valid/i);
  });

  it('names the saved issuer when the test fails, and blames no credentials', async () => {
    answers['POST /sso/providers/org-p/test'] = () => json({ success: false, error: 'No answer from the issuer' }, 400);
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Test:/ }));
    const result = await screen.findByTestId('sso-test-result');
    expect(result).toHaveTextContent('No answer from the issuer');
    expect(result).toHaveTextContent('https://saved.example.com');
    expect(result).not.toHaveTextContent(/credentials/i);
  });

  it('a window closed before the answer stays closed', async () => {
    let answer = (_: Response) => {};
    answers['POST /sso/providers/org-p/test'] = () => new Promise((resolve) => { answer = resolve; });
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Test:/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close' }));
    await act(async () => { answer(json({ success: true, discovery: DISCOVERY })); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('typed values', () => {
  it('Escape and Cancel ask before they are lost, and close at once when nothing was typed', async () => {
    render(<SsoProvidersPage />);
    let dialog = await openEdit();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    dialog = await openEdit();
    typeName('Typed');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Provider name')).toHaveValue('Typed');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a change that was taken back is no change, also when the stored mapping is short', async () => {
    render(<SsoProvidersPage />);
    const dialog = await openEdit();
    typeName('Contoso Okta!');
    typeName('Contoso Okta');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a preset that was applied counts as a change', async () => {
    answers['GET /sso/presets'] = () => json({ data: [{ id: 'okta', name: 'Okta', scopes: 'openid groups', attributeMapping: { email: 'email', name: 'name', groups: 'groups' } }] });
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add SSO Provider' });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Okta' })).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Provider preset'), { target: { value: 'okta' } });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
  });

  it('stay when the redirect URI is switched and the list is read again', async () => {
    answers['POST /sso/providers/org-p/redirect-uri-mode'] = () =>
      json({ data: { callback: { ...details().callback, redirectUriMode: 'per_provider' } } });
    render(<SsoProvidersPage />);
    await openEdit();
    typeName('Typed');
    let answer = (_: Response) => {};
    answers['GET /sso/providers'] = () => new Promise((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId('sso-callback-switch'));
    fireEvent.click(await screen.findByTestId('sso-callback-switch-confirm'));
    await waitFor(() => expect(calls('GET', '/sso/providers')).toHaveLength(2));
    expect(screen.getByLabelText('Provider name')).toHaveValue('Typed');
    await act(async () => { answer(json({ data: [row({})] })); });
    await waitFor(() => expect(screen.queryByTestId('sso-callback-switch')).toBeNull());
    expect(screen.getByLabelText('Provider name')).toHaveValue('Typed');
  });

  it('a refused address is explained in the words of the page', async () => {
    render(<SsoProvidersPage />);
    await openEdit();
    fireEvent.change(screen.getByLabelText('Issuer URL'), { target: { value: 'nonsense' } });
    fireEvent.submit(screen.getByTestId('provider-save').closest('form')!);
    expect(await screen.findByText('Enter a full address, such as https://your-tenant.okta.com')).toBeInTheDocument();
  });
});

describe('Delete', () => {
  it('names the provider in a shared question, and stays open when the server refuses', async () => {
    answers['DELETE /sso/providers/org-p'] = () => json({ error: 'refused' }, 409);
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Delete:/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete SSO Provider' });
    expect(dialog).toHaveTextContent('Contoso Okta');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete provider' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByRole('dialog', { name: 'Delete SSO Provider' })).toBeInTheDocument();
  });
});

describe('the list cannot be read again after a save', () => {
  const ORG = 'GET /sso/providers';
  const TEAM = 'GET /sso/providers?scope=partner';
  const team = () => json({ data: [row({ id: 'pp', name: 'Team Login', partnerId: 'p-1' })] });
  const down = () => json({ error: 'down' }, 500);
  const lost = () => Promise.reject(new Error('Failed to fetch'));
  /** Activates the provider of the organization; the reads behind it get `then`. */
  const activate = async (then: Record<string, () => Response | Promise<Response>>) => {
    answers[TEAM] = team;
    render(<SsoProvidersPage />);
    await screen.findByText('Contoso Okta');
    Object.assign(answers, then);
    const before = calls('GET', '/sso/providers').length;
    fireEvent.click(screen.getByRole('button', { name: /^Activate:.*Contoso/ }));
    await waitFor(() => expect(calls('GET', '/sso/providers').length).toBe(before + 1));
    await act(async () => {});
  };

  it.each([
    ['the organization', { [ORG]: down }],
    ['the organization, without an answer', { [ORG]: lost }],
    ['the partner', { [ORG]: () => json({ data: [row({ status: 'active' })] }), [TEAM]: down }],
    ['both', { [ORG]: down, [TEAM]: lost }],
  ])('keeps the providers when those of %s fail, the saved one as it was saved', async (_whose, then) => {
    await activate(then);
    expect(screen.getByText('Team Login')).toBeInTheDocument();
    expect(screen.getByText('Contoso Okta')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Deactivate:.*Contoso/ })).toBeInTheDocument();
    expect(screen.getByTestId('sso-providers-stale')).toHaveTextContent('What is shown may be out of date.');
    expect(screen.queryByTestId('sso-providers-error')).toBeNull();
  });

  it('Retry keeps the providers on screen, takes one press, and ends the notice', async () => {
    await activate({ [ORG]: down });
    let arrive!: (res: Response) => void;
    answers[ORG] = () => new Promise((resolve) => { arrive = resolve; });
    const before = calls('GET', '/sso/providers').length;
    fireEvent.click(screen.getByTestId('sso-providers-stale-retry'));
    fireEvent.click(screen.getByTestId('sso-providers-stale-retry'));
    expect(calls('GET', '/sso/providers')).toHaveLength(before + 1);
    expect(screen.getByText('Contoso Okta')).toBeInTheDocument();
    await act(async () => arrive(json({ data: [row({ name: 'Contoso Entra' })] })));
    expect(screen.getByText('Contoso Entra')).toBeInTheDocument();
    expect(screen.queryByTestId('sso-providers-stale')).toBeNull();
  });

  it.each([403, 404])('keeps no provider of the part that answers %s', async (status) => {
    await activate({ [ORG]: () => json({ error: 'no' }, status), [TEAM]: lost });
    expect(screen.queryByText('Contoso Okta')).toBeNull();
    expect(screen.getByText('Team Login')).toBeInTheDocument();
    expect(screen.getByTestId('sso-providers-error')).toBeInTheDocument();
  });

  it('keeps nothing once another organization is in view', async () => {
    answers[TEAM] = team;
    const { rerender } = render(<SsoProvidersPage />);
    await screen.findByText('Contoso Okta');
    Object.assign(answers, { [ORG]: down, [TEAM]: down });
    scopeRef.current = org('org-2');
    rerender(<SsoProvidersPage />);
    expect(await screen.findByTestId('sso-providers-error')).toBeInTheDocument();
    expect(screen.queryByText('Contoso Okta')).toBeNull();
    expect(screen.queryByText('Team Login')).toBeNull();
  });

  it.each([
    ['after another one', () => { scopeRef.current = org('org-1'); }, 'org-2'],
    ['when it was still being chosen at first', () => {
      scopeRef.current = { ready: false, status: 'loading', scope: null, orgId: null, org: null, error: null };
      answers[ORG] = () => json({ error: 'Organization ID required' }, 400);
    }, 'org-1'],
  ])('says that the providers of an organization were never read, %s', async (_when, first, next) => {
    answers[TEAM] = team;
    first();
    const { rerender } = render(<SsoProvidersPage />);
    await waitFor(() => expect(calls('GET', '/sso/providers?scope=partner')).toHaveLength(1));
    await act(async () => {});
    answers[ORG] = down;
    scopeRef.current = org(next);
    rerender(<SsoProvidersPage />);
    expect(await screen.findByTestId('sso-providers-error')).toBeInTheDocument();
    expect(screen.queryByTestId('sso-providers-stale')).toBeNull();
    expect(screen.getByText('Team Login')).toBeInTheDocument();
    expect(screen.queryByText('Contoso Okta')).toBeNull();
  });
});
