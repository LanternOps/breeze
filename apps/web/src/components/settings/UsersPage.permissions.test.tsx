import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const session = vi.hoisted(() => ({ granted: ['*:*'] as string[] }));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({
  ...(await orig<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: ReactNode }) => table,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({
      user: {
        id: 'me',
        permissions: session.granted.map((grant) => {
          const [resource, action] = grant.split(':');
          return { resource, action };
        }),
      },
      tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner' }))}.s` },
    }), { getState: () => ({ user: { id: 'me' } }) }),
}));
const ORGS = [{ id: 'o-1', name: 'Acme Dental' }, { id: 'o-2', name: 'Brightside Law' }, { id: 'o-3', name: 'Corner Cafe' }];
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel: (s: { organizations: unknown[] }) => unknown) => sel({ organizations: ORGS }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import UsersPage from './UsersPage';
import { openMenu } from './settingsListTestKit';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const person = (id: string, name: string, more: object = {}) => ({
  id, name, email: `${id}@example.com`, roleName: 'Admin', status: 'active', mfaProtected: true, orgAccess: 'all', orgIds: null, ...more,
});
const ROLES = [{ id: 'role-a', name: 'Admin', scope: 'partner' }, { id: 'role-b', name: 'Viewer', scope: 'partner' }];

let people: object[];
beforeEach(() => {
  vi.clearAllMocks();
  session.granted = ['*:*'];
  people = [person('me', 'Morgan'), person('u-1', 'Tessa', { status: 'invited' })];
  fetchMock.mockImplementation(async (url) => {
    if (url === '/users') return json({ data: people });
    if (url === '/users/roles') return json({ data: ROLES });
    return json({ success: true });
  });
});

async function openPage() {
  render(<UsersPage />);
  await screen.findByText('Tessa');
}

describe('UsersPage — offers only what the server allows', () => {
  const OFFERS: [string[], string[]][] = [
    [['users:read'], []],
    [['users:read', 'users:invite'], ['user-list-invite', 'user-resend-invite-u-1', 'user-edit-u-1']],
    [['users:read', 'users:write'], ['user-edit-u-1', 'user-mobile-devices-u-1', 'user-reset-mfa-u-1']],
    [['users:read', 'users:delete'], ['user-remove-u-1']],
  ];
  const ALL = [...new Set(OFFERS.flatMap(([, offered]) => offered))];

  it.each(OFFERS)('%j', async (granted, offered) => {
    session.granted = granted;
    await openPage();
    openMenu('user-menu-u-1');
    expect(ALL.filter(id => screen.queryByTestId(id)).sort()).toEqual([...offered].sort());
  });

  it('has no Edit on your own row, where the server refuses both the role and the organizations', async () => {
    await openPage();
    expect(screen.queryByTestId('user-edit-me')).toBeNull();
    expect(screen.getByTestId('user-edit-u-1')).toBeInTheDocument();
  });

  it('Edit shows the role as text to somebody who may change only the organizations', async () => {
    session.granted = ['users:read', 'users:invite'];
    await openPage();
    fireEvent.click(screen.getByTestId('user-edit-u-1'));
    expect(screen.getByLabelText(/^Role$/)).toBeDisabled();
    expect(screen.getByLabelText('Access level')).toBeEnabled();
  });

  it('Edit has no organizations for somebody who may change only the role', async () => {
    session.granted = ['users:read', 'users:write'];
    await openPage();
    fireEvent.click(screen.getByTestId('user-edit-u-1'));
    expect(screen.getByLabelText(/^Role$/)).toBeEnabled();
    expect(screen.queryByLabelText('Access level')).toBeNull();
  });
});

describe('UsersPage — what a row says', () => {
  it('names the organizations a person can reach', async () => {
    people = [
      person('u-1', 'Tessa'),
      person('u-2', 'Noor', { orgAccess: 'none' }),
      person('u-3', 'Kim', { orgAccess: 'selected', orgIds: ['o-1', 'o-2'] }),
      person('u-4', 'Robin', { orgAccess: 'selected', orgIds: ['o-1', 'o-2', 'o-3', 'o-gone'] }),
    ];
    await openPage();
    expect(screen.getByText('Organization access')).toBeInTheDocument();
    expect(screen.getByTestId('user-orgs-u-1')).toHaveTextContent('All organizations');
    expect(screen.getByTestId('user-orgs-u-2')).toHaveTextContent('No organization access');
    expect(screen.getByTestId('user-orgs-u-3')).toHaveTextContent('Acme Dental, Brightside Law');
    const many = screen.getByTestId('user-orgs-u-4');
    expect(within(many).getByText('4 organizations')).toBeInTheDocument();
    expect(many).toHaveTextContent('Corner Cafe');
    expect(many).toHaveTextContent('1 that is not in your list');
  });

  it('a disabled person reads "Disabled", in the colour of a state', async () => {
    people = [person('u-1', 'Tessa', { status: 'disabled' })];
    await openPage();
    expect(screen.getByText('Disabled').className).toContain('destructive');
  });

  it('calls the phones of a person mobile devices', async () => {
    await openPage();
    openMenu('user-menu-u-1');
    const link = screen.getByTestId('user-mobile-devices-u-1');
    expect(link).toHaveTextContent('Mobile devices');
    expect(link).toHaveAttribute('href', '/admin/users/u-1/devices');
  });
});

describe('UsersPage — nothing is lost', () => {
  it('a refused invite keeps what was typed, and Cancel waits for the answer', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('user-list-invite'));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByLabelText(/Email/), { target: { value: 'new@example.com' } });
    fireEvent.change(dialog.getByLabelText(/Name/), { target: { value: 'Sam' } });
    fireEvent.change(dialog.getByLabelText(/Role/), { target: { value: 'role-a' } });
    let answer = (_: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.submit(dialog.getByLabelText(/Email/).closest('form')!);
    await waitFor(() => expect(screen.getByTestId('invite-cancel')).toBeDisabled());
    answer(json({ error: 'refused' }, 400));
    await waitFor(() => expect(screen.getByTestId('invite-cancel')).toBeEnabled());
    expect(dialog.getByLabelText(/Email/)).toHaveValue('new@example.com');
  });

  it('Escape in a filled invite asks first', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('user-list-invite'));
    fireEvent.change(screen.getByTestId('invite-name-input'), { target: { value: 'Noor' } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('invite-name-input')).toHaveValue('Noor');
  });

  it('the search stays when the list is read again after an action', async () => {
    await openPage();
    fireEvent.change(screen.getByTestId('user-search'), { target: { value: 'tess' } });
    openMenu('user-menu-u-1');
    fireEvent.click(screen.getByTestId('user-reset-mfa-u-1'));
    fireEvent.click(screen.getByTestId('user-reset-mfa-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fetchMock.mock.calls.filter(([url]) => url === '/users')).toHaveLength(2);
    expect(screen.getByTestId('user-search')).toHaveValue('tess');
  });

  it('the questions name the person and the address', async () => {
    await openPage();
    openMenu('user-menu-u-1');
    fireEvent.click(screen.getByTestId('user-remove-u-1'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Remove Tessa (u-1@example.com)? They lose access immediately.');
  });
});
