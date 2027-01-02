import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import '@/lib/i18n';
import { openMenu } from '@/components/settings/settingsListTestKit';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '@/stores/auth';
import OrgUsersTab from './OrgUsersTab';

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('@/components/shared/ResponsiveTable', async (orig) => ({
  ...(await orig<typeof import('@/components/shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: ReactNode }) => table,
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast }));
const granted = vi.hoisted(() => new Set<string>());
const access = vi.hoisted(() => ({ full: true }));
vi.mock('@/lib/fullPartnerAccess', () => ({ useFullPartnerAccess: () => access.full }));
vi.mock('@/lib/permissions', async (orig) => ({
  ...(await orig<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

const ORG = 'org-1';
const USERS = `/orgs/${ORG}/users`;
const ROLE_ADMIN = { id: 'role-admin', name: 'Org Admin', scope: 'organization' };
const ROLE_VIEWER = { id: 'role-viewer', name: 'Org Viewer', scope: 'organization' };
const ROLE_PARTNER = { id: 'role-partner', name: 'Partner Admin', scope: 'partner' };
const DANA = {
  id: 'u-dana',
  name: 'Dana Reed',
  email: 'dana@acme.test',
  roleId: ROLE_ADMIN.id,
  roleName: ROLE_ADMIN.name,
  status: 'active',
  lastLoginAt: '2026-11-02T10:00:00.000Z',
  mfaEnabled: true,
  mfaProtected: true,
  mfaStatus: 'enrolled',
  siteIds: null,
};
const IVO = {
  id: 'u-ivo',
  name: 'Ivo Lang',
  email: 'ivo@acme.test',
  roleId: ROLE_VIEWER.id,
  roleName: ROLE_VIEWER.name,
  status: 'invited',
  lastLoginAt: null,
  mfaEnabled: false,
  mfaProtected: false,
  mfaStatus: 'not_required',
  siteIds: ['site-a'],
};
const SITES = [
  { id: 'site-a', name: 'Head office' },
  { id: 'site-b', name: 'Warehouse' },
];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const orgFetch = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const keepFocus = vi.fn();
let members: unknown[];
let team: unknown[];
let answer: (path: string, init: RequestInit) => Response | Promise<Response>;

const writes = () => orgFetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');
const listReads = () => orgFetch.mock.calls.filter(([path, init]) => path === USERS && !init?.method).length;
const bodyOf = (call: [string, RequestInit?]) => JSON.parse(String(call[1]?.body));
/** A press on an item of a member's menu. */
const pressItem = async (testId: string) => {
  const member = testId.endsWith('u-dana') ? 'u-dana' : 'u-ivo';
  await screen.findByTestId(`user-menu-${member}`);
  openMenu(`user-menu-${member}`);
  await userEvent.click(screen.getByTestId(testId));
};
const toasts = () => showToast.mock.calls.map(([toast]) => toast as { type: string; message: string; copyValue?: string });
const show = () => render(<OrgUsersTab orgId={ORG} orgName="Acme Dental" orgFetch={orgFetch as never} keepFocus={keepFocus} />);

beforeEach(() => {
  members = [DANA, IVO];
  team = [];
  answer = () => json({ success: true });
  granted.clear();
  access.full = true;
  for (const grant of ['users:read', 'users:invite', 'users:write', 'users:delete', 'sites:read']) granted.add(grant);
  useAuthStore.setState({ user: { id: 'me', email: 'me@msp.test' } as never });
  showToast.mockReset();
  keepFocus.mockReset();
  vi.mocked(handleSessionExpired).mockReset();
  orgFetch.mockReset();
  orgFetch.mockImplementation(async (path, init) => {
    if (init?.method && init.method !== 'GET') return answer(path, init);
    if (path === USERS) return json({ data: members });
    if (path === '/users') return json({ data: team });
    if (path === '/roles') return json({ data: [ROLE_PARTNER, ROLE_ADMIN, ROLE_VIEWER] });
    throw new Error(`unexpected read ${path}`);
  });
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: SITES, pagination: { page: 1, limit: 100, total: 2 } }));
});

describe('OrgUsersTab — list', () => {
  it('lists the members with their role and site reach, and reads nothing else', async () => {
    show();
    expect(await screen.findByText('Dana Reed')).toBeInTheDocument();
    expect(screen.getByText('Org Viewer')).toBeInTheDocument();
    expect(screen.getByTestId('user-sites-u-dana')).toHaveTextContent('All sites');
    expect(screen.getByTestId('user-sites-u-ivo')).toHaveTextContent('1 site');
    expect(orgFetch.mock.calls.map(([path]) => path)).toEqual([USERS]);
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('has a first-use state that opens the invite form', async () => {
    members = [];
    show();
    expect(await screen.findByTestId('org-users-empty')).toHaveTextContent('Nobody signs in for Acme Dental yet');
    await userEvent.click(screen.getByTestId('org-users-empty-invite'));
    expect(await screen.findByTestId('invite-user-modal')).toBeInTheDocument();
  });

  it('says that the list could not be loaded instead of drawing it empty', async () => {
    orgFetch.mockImplementation(async () => json({ error: 'boom' }, 500));
    show();
    expect(await screen.findByTestId('org-users-error')).toHaveTextContent("The organization's users could not be loaded");
    expect(screen.queryByTestId('org-users-empty')).toBeNull();
  });
});

describe('OrgUsersTab — each action needs its own grant', () => {
  const ACTIONS = {
    'users:invite': ['user-list-invite', 'user-resend-invite-u-ivo'],
    'users:write': ['user-edit-u-dana', 'user-reset-mfa-u-dana'],
    'users:delete': ['user-remove-u-dana'],
  };

  it.each(Object.entries(ACTIONS))('%s alone', async (grant, shown) => {
    granted.clear();
    granted.add('users:read').add(grant);
    show();
    await screen.findByText('Dana Reed');
    for (const id of Object.values(ACTIONS).flat()) {
      openMenu(`user-menu-${id.endsWith('u-ivo') ? 'u-ivo' : 'u-dana'}`);
      expect(screen.queryByTestId(id) !== null, id).toBe(shown.includes(id));
    }
  });

  it('a reader without users:invite gets no invite button in the first-use state', async () => {
    granted.delete('users:invite');
    members = [];
    show();
    await screen.findByTestId('org-users-empty');
    expect(screen.queryByTestId('org-users-empty-invite')).toBeNull();
  });
});

describe('OrgUsersTab — invite', () => {
  const openForm = async () => {
    show();
    await userEvent.click(await screen.findByTestId('user-list-invite'));
    await screen.findByRole('option', { name: 'Org Viewer' });
  };
  const fill = async () => {
    await userEvent.type(screen.getByTestId('invite-name-input'), 'Noor Vale');
    await userEvent.type(screen.getByTestId('invite-email-input'), 'noor@acme.test');
    await userEvent.selectOptions(screen.getByTestId('invite-role-select'), ROLE_VIEWER.id);
  };
  const send = () => userEvent.click(screen.getByTestId('invite-submit'));

  it('offers organization roles only', async () => {
    await openForm();
    const options = within(screen.getByTestId('invite-role-select')).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Choose a role', 'Org Admin', 'Org Viewer']);
    expect(screen.queryByLabelText('Access level')).toBeNull();
  });

  it('sends exactly the fields the route accepts, without siteIds for all sites', async () => {
    answer = () => json({ id: 'u-noor', inviteEmailSent: true }, 201);
    await openForm();
    await fill();
    await send();
    await waitFor(() => expect(screen.queryByTestId('invite-user-modal')).toBeNull());
    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toBe(`${USERS}/invite`);
    expect(bodyOf(writes()[0])).toEqual({ email: 'noor@acme.test', name: 'Noor Vale', roleId: ROLE_VIEWER.id });
    expect(toasts()).toEqual([expect.objectContaining({ type: 'success', message: 'Invitation sent to noor@acme.test' })]);
    await waitFor(() => expect(listReads()).toBe(2));
  });

  it('sends the chosen sites of this organization', async () => {
    await openForm();
    await fill();
    await userEvent.selectOptions(screen.getByTestId('invite-site-access'), 'selected');
    await userEvent.click(screen.getByTestId('invite-site-search'));
    await userEvent.click(await screen.findByTestId('invite-site-option-site-b'));
    await send();
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(bodyOf(writes()[0]).siteIds).toEqual(['site-b']);
    const [path, init] = vi.mocked(fetchWithAuth).mock.calls[0];
    expect(path).toContain(`organizationId=${ORG}`);
    expect(init).toMatchObject({ orgIdOverride: ORG });
  });

  it('leaves the site restriction out for a member who cannot read sites', async () => {
    granted.delete('sites:read');
    await openForm();
    expect(screen.queryByTestId('invite-site-access')).toBeNull();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('gives the link to pass on when no email went out', async () => {
    answer = () => json({ id: 'u-noor', inviteEmailSent: false, inviteUrl: 'https://rmm.test/accept/x' }, 201);
    await openForm();
    await fill();
    await send();
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toMatchObject({ type: 'warning', copyValue: 'https://rmm.test/accept/x' });
  });

  it.each<[string, number, Record<string, unknown>, RegExp]>([
    ['a member of the partner team', 409, { code: 'PARTNER_MEMBER_USE_MOVE', error: 'raw' }, /on your own team.*Settings > Users/],
    ['a member of another organization', 409, { code: 'MEMBER_OF_ANOTHER_ORG', error: 'raw' }, /another of your organizations/],
    ['someone already here', 409, { code: 'CONFLICT', error: 'User already exists in this scope' }, /already a member of this organization/],
    ['an account that changed meanwhile', 409, { code: 'CONFLICT', error: 'The account changed while the invite was being processed. Try again.' }, /changed while the invitation/],
    ['a caller without MFA', 403, { code: 'MFA_REQUIRED', error: 'MFA required' }, /multi-factor authentication/],
    ['a caller who lost full access', 403, { error: 'Full partner organization access required' }, /access to all organizations/],
    ['a caller whose access changed', 409, { error: 'Your access changed while this request ran; retry' }, /Your own access changed/],
    ['a role above the caller', 403, { error: 'Cannot assign a role with permission not held by caller: a:b' }, /your own role does not have/],
    ['a role that is gone', 400, { error: 'Invalid role for this scope' }, /can't be used in this organization/],
    ['an organization that was suspended', 404, { error: 'Organization not found' }, /suspended or archived/],
  ])('explains in the form: %s', async (_who, status, body, text) => {
    answer = () => json(body, status);
    await openForm();
    await fill();
    await send();
    expect(await screen.findByTestId('invite-error')).toHaveTextContent(text);
    // The form stays as it was filled in, and the refusal is said once.
    expect(screen.getByTestId('invite-email-input')).toHaveValue('noor@acme.test');
    expect(showToast).not.toHaveBeenCalled();
    await waitFor(() => expect(listReads()).toBe(2));
  });

  it('a server fault is a toast, and the form stays', async () => {
    answer = () => json({ error: 'boom', code: 'INVITE_FAILED' }, 500);
    await openForm();
    await fill();
    await send();
    await waitFor(() => expect(toasts()).toEqual([expect.objectContaining({ type: 'error' })]));
    expect(screen.getByTestId('invite-user-modal')).toBeInTheDocument();
    expect(screen.queryByTestId('invite-error')).toBeNull();
  });

  it('says that the roles could not be loaded', async () => {
    orgFetch.mockImplementation(async (path) => (path === USERS ? json({ data: members }) : json({ error: 'no' }, 500)));
    show();
    await userEvent.click(await screen.findByTestId('user-list-invite'));
    expect(await screen.findByTestId('invite-error')).toHaveTextContent('roles could not be loaded');
  });
});

describe('OrgUsersTab — change role', () => {
  const openRole = async () => {
    show();
    await userEvent.click(await screen.findByTestId('user-edit-u-dana'));
    await screen.findByRole('option', { name: 'Org Viewer' });
  };
  const choose = async () => {
    await userEvent.selectOptions(screen.getByTestId('org-member-role-select'), ROLE_VIEWER.id);
    await userEvent.click(screen.getByTestId('org-member-role-submit'));
  };

  it('gives the member another organization role', async () => {
    await openRole();
    expect(within(screen.getByTestId('org-member-role-select')).queryByText('Partner Admin')).toBeNull();
    expect(screen.getByTestId('org-member-role-select')).toHaveValue(ROLE_ADMIN.id);
    await choose();
    await waitFor(() => expect(screen.queryByTestId('org-member-role-dialog')).toBeNull());
    expect(writes().map((call) => [call[0], bodyOf(call)])).toEqual([[`${USERS}/u-dana/role`, { roleId: ROLE_VIEWER.id }]]);
    expect(toasts()).toEqual([expect.objectContaining({ type: 'success' })]);
    expect(keepFocus).toHaveBeenCalled();
  });

  it('asks nothing of the server when the role stays: that would sign the member out', async () => {
    await openRole();
    await userEvent.click(screen.getByTestId('org-member-role-submit'));
    expect(screen.queryByTestId('org-member-role-dialog')).toBeNull();
    expect(writes()).toHaveLength(0);
  });

  it.each<[string, number, string, RegExp]>([
    ['access elsewhere', 403, "This user also has access outside this organization. Ask your service provider's administrator to make this change.", /also has access outside this organization/],
    ['a role above the caller', 403, 'Cannot assign a role broader than caller permissions', /your own role does not have/],
  ])('explains in the dialog: %s', async (_what, status, error, text) => {
    answer = () => json({ error }, status);
    await openRole();
    await choose();
    expect(await screen.findByTestId('org-member-role-error')).toHaveTextContent(text);
    expect(screen.getByTestId('org-member-role-error')).not.toHaveTextContent('service provider');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('closes when the member is gone from the list', async () => {
    answer = () => {
      members = [IVO];
      return json({ error: 'User not found' }, 404);
    };
    await openRole();
    await choose();
    await waitFor(() => expect(screen.queryByTestId('org-member-role-dialog')).toBeNull());
    expect(screen.queryByText('Dana Reed')).toBeNull();
  });
});

describe.each([
  { what: 'remove', opener: 'user-remove-u-dana', confirm: 'org-member-remove-confirm', dialog: 'org-member-remove-dialog', method: 'DELETE', path: `${USERS}/u-dana` },
  { what: 'reset MFA', opener: 'user-reset-mfa-u-dana', confirm: 'org-member-reset-mfa-confirm', dialog: 'org-member-reset-mfa-dialog', method: 'POST', path: `${USERS}/u-dana/mfa/reset` },
])('OrgUsersTab — $what', ({ opener, confirm, dialog, method, path }) => {
  const run = async () => {
    show();
    await pressItem(opener);
    expect(screen.getByTestId(dialog)).toHaveTextContent('Dana Reed (dana@acme.test)');
    expect(writes()).toHaveLength(0);
    await userEvent.click(screen.getByTestId(confirm));
  };

  it('asks first, then does it and reads the list again', async () => {
    await run();
    await waitFor(() => expect(screen.queryByTestId(dialog)).toBeNull());
    expect(writes().map(([url, init]) => [init?.method, url])).toEqual([[method, path]]);
    expect(toasts()).toEqual([expect.objectContaining({ type: 'success' })]);
    await waitFor(() => expect(listReads()).toBe(2));
  });

  it.each<[string, number, Record<string, unknown>, RegExp]>([
    ['access elsewhere', 403, { error: 'This user also has access outside this organization. Ask someone.' }, /also has access outside this organization, for example/],
    ['a caller without MFA', 403, { code: 'MFA_REQUIRED', error: 'MFA required' }, /multi-factor authentication/],
    ['a member with more rights', 403, { error: 'Cannot assign a role with permission not held by caller: a:b' }, /your own role does not have/],
    ['a member who is gone', 404, { code: 'NOT_FOUND', error: 'User not found' }, /no longer a member/],
  ])('explains a refusal in a toast: %s', async (_what, status, body, text) => {
    answer = () => json(body, status);
    await run();
    await waitFor(() => expect(toasts()).toEqual([expect.objectContaining({ type: 'error', message: expect.stringMatching(text) })]));
    await waitFor(() => expect(listReads()).toBe(2));
  });

  it('an ended session goes to sign-in without a toast', async () => {
    answer = () => json({ error: 'Unauthorized' }, 401);
    await run();
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalled());
    expect(showToast).not.toHaveBeenCalled();
    expect(listReads()).toBe(1);
  });
});

describe('OrgUsersTab — refusals of one action only', () => {
  it.each([
    ['MFA is not enabled for this user', 400, /no MFA to reset/],
    ['User membership changed; retry the reset', 409, /This user changed/],
  ])('MFA reset: %s', async (error, status, text) => {
    answer = () => json({ error }, status);
    show();
    await pressItem('user-reset-mfa-u-dana');
    await userEvent.click(screen.getByTestId('org-member-reset-mfa-confirm'));
    await waitFor(() => expect(toasts()).toEqual([expect.objectContaining({ type: 'error', message: expect.stringMatching(text) })]));
  });
});

describe('OrgUsersTab — resend invite', () => {
  it('sends it once for two presses and tells how it went', async () => {
    let release!: (res: Response) => void;
    answer = () => new Promise<Response>((resolve) => (release = resolve));
    show();
    await pressItem('user-resend-invite-u-ivo');
    await pressItem('user-resend-invite-u-ivo');
    expect(writes().map(([url]) => url)).toEqual([`${USERS}/u-ivo/resend-invite`]);
    release(json({ success: true, inviteEmailSent: true }));
    await waitFor(() => expect(toasts()).toEqual([expect.objectContaining({ type: 'success' })]));
    // The mail state of the row is the present one.
    await waitFor(() => expect(listReads()).toBe(2));
  });

  it.each([
    ['User is not in invited status', 400, /already accepted/],
    ['User membership changed; retry the resend', 409, /This user changed/],
    ["Cannot resolve the invited user's role for this scope", 403, /can't be used in this organization/],
  ])('explains: %s', async (error, status, text) => {
    answer = () => json({ error }, status);
    show();
    await pressItem('user-resend-invite-u-ivo');
    await waitFor(() => expect(toasts()).toEqual([expect.objectContaining({ type: 'error', message: expect.stringMatching(text) })]));
    await waitFor(() => expect(listReads()).toBe(2));
  });
});

describe('OrgUsersTab — someone who is on the partner team (#12683)', () => {
  const NOOR = { id: 'u-noor', name: 'Noor Haddad', email: 'Noor@acme.test', status: 'active' };
  const teamReads = () => orgFetch.mock.calls.filter(([path]) => path === '/users').length;

  async function refuse(code = 'PARTNER_MEMBER_USE_MOVE', email = 'noor@acme.test') {
    team = [{ ...NOOR, id: 'u-else', email: 'else@acme.test' }, NOOR];
    answer = () => json({ error: 'raw', code }, 409);
    show();
    await userEvent.click(await screen.findByTestId('user-list-invite'));
    await screen.findByRole('option', { name: 'Org Admin' });
    await userEvent.type(screen.getByTestId('invite-email-input'), email);
    await userEvent.type(screen.getByTestId('invite-name-input'), 'Noor');
    await userEvent.selectOptions(screen.getByTestId('invite-role-select'), ROLE_ADMIN.id);
    await userEvent.click(screen.getByTestId('invite-submit'));
    await screen.findByTestId('invite-error');
  }

  it('leads from the refused invitation to the move into this organization, then reads the list again', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (path, init) => {
      if (init?.method === 'POST') return json({ success: true });
      if (String(path).startsWith('/roles')) return json({ data: [ROLE_ADMIN] });
      return json({ data: [], pagination: { page: 1, limit: 100, total: 0 } });
    });
    await refuse();
    const button = await screen.findByTestId('org-users-move-teammate');
    expect(button).toHaveTextContent('Move Noor Haddad to this organization…');
    await userEvent.click(button);
    expect(screen.queryByTestId('invite-user-modal')).toBeNull();
    expect(screen.getByTestId('move-user-dialog')).toHaveTextContent('Noor Haddad (Noor@acme.test) leaves your team and becomes a member of Acme Dental');
    expect(screen.queryByTestId('move-user-org')).toBeNull();

    await screen.findByRole('option', { name: 'Org Admin' });
    await userEvent.selectOptions(screen.getByTestId('move-user-role'), ROLE_ADMIN.id);
    const before = listReads();
    await userEvent.click(screen.getByTestId('move-user-submit'));
    await waitFor(() => expect(screen.queryByTestId('move-user-dialog')).toBeNull());
    const move = vi.mocked(fetchWithAuth).mock.calls.find(([, init]) => init?.method === 'POST');
    expect(move![0]).toBe('/users/u-noor/move-to-org');
    expect(JSON.parse(String(move![1]!.body))).toEqual({ orgId: ORG, roleId: ROLE_ADMIN.id });
    await waitFor(() => expect(listReads()).toBe(before + 1));
  });

  it.each<[string, () => void]>([
    ['without users:delete', () => granted.delete('users:delete')],
    ['without access to every organization', () => { access.full = false; }],
  ])('only explains it %s', async (_case, restrict) => {
    restrict();
    await refuse();
    expect(screen.getByTestId('invite-error')).toHaveTextContent('Move to organization…');
    expect(teamReads()).toBe(0);
    expect(screen.queryByTestId('org-users-move-teammate')).toBeNull();
  });

  it('says that nobody can move themselves when the address is your own, and offers no move (#15363)', async () => {
    await refuse(undefined, 'Me@MSP.test');
    expect(screen.getByTestId('invite-error')).toHaveTextContent('This is your own account.');
    expect(screen.getByTestId('invite-error')).toHaveTextContent("You can't move yourself");
    expect(screen.getByTestId('invite-error')).not.toHaveTextContent('Move to organization…');
    expect(teamReads()).toBe(0);
    expect(screen.queryByTestId('org-users-move-teammate')).toBeNull();
  });

  it('knows you by id when the signed-in email is out of date (#15363)', async () => {
    useAuthStore.setState({ user: { id: NOOR.id, email: 'old@acme.test' } as never });
    await refuse();
    await waitFor(() => expect(screen.getByTestId('invite-error')).toHaveTextContent('This is your own account.'));
    expect(teamReads()).toBe(1);
    expect(screen.queryByTestId('org-users-move-teammate')).toBeNull();
  });

  it('keeps the explanation of another refusal for your own address (#15363)', async () => {
    await refuse('MEMBER_OF_ANOTHER_ORG', 'me@msp.test');
    expect(screen.getByTestId('invite-error')).not.toHaveTextContent('This is your own account.');
  });

  it('is not offered for another refusal', async () => {
    await refuse('MEMBER_OF_ANOTHER_ORG');
    expect(teamReads()).toBe(0);
    expect(screen.queryByTestId('org-users-move-teammate')).toBeNull();
  });
});
