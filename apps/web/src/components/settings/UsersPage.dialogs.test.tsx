import { i18n } from '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const session = vi.hoisted(() => ({ scope: 'partner' }));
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
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: { id: 'me', permissions: [{ resource: '*', action: '*' }] }, tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: session.scope }))}.s` } }), { getState: () => ({ user: { id: 'me' } }) }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel: (s: { organizations: unknown[] }) => unknown) => sel({ organizations: [] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import UsersPage from './UsersPage';
import { openMenu } from './settingsListTestKit';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { leavingAsks } from '@/__tests__/leavingAsks';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const ROLES = [{ id: 'role-a', name: 'Admin' }, { id: 'role-b', name: 'Viewer' }];
const USER = { id: 'u-1', name: 'Tessa', email: 'tessa@example.com', roleName: 'Admin', status: 'active', mfaProtected: true };

let inviteAnswer: () => Response;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.clearAllMocks();
  session.scope = 'partner';
  inviteAnswer = () => json({ id: 'u-2', inviteEmailSent: true }, 201);
  fetchMock.mockImplementation(async (url) => {
    if (url === '/users') return json({ data: [USER] });
    if (url === '/users/roles') return json({ data: ROLES.map(role => ({ ...role, scope: session.scope })) });
    if (url === '/users/invite') return inviteAnswer();
    return json({ success: true });
  });
});

async function openPage() {
  render(<UsersPage />);
  await screen.findByText('Tessa');
}

async function sendInvite() {
  await openPage();
  fireEvent.click(screen.getByTestId('user-list-invite'));
  await screen.findByRole('option', { name: 'Viewer' });
  fireEvent.change(screen.getByTestId('invite-name-input'), { target: { value: 'Noor' } });
  fireEvent.change(screen.getByTestId('invite-email-input'), { target: { value: 'noor@example.com' } });
  fireEvent.change(screen.getByTestId('invite-role-select'), { target: { value: 'role-b' } });
  fireEvent.click(screen.getByTestId('invite-submit'));
}

const inviteBody = async () => {
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/users/invite')).toBe(true));
  return JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/users/invite')![1]!.body));
};

describe('UsersPage — invite', () => {
  it('an organization session sends no organization access, which the API refuses there', async () => {
    session.scope = 'organization';
    await sendInvite();
    expect(await inviteBody()).toEqual({ email: 'noor@example.com', name: 'Noor', roleId: 'role-b' });
  });

  it('asks nothing about an invite that was just sent, while the list is read again', async () => {
    let sent = false;
    inviteAnswer = () => { sent = true; return json({ id: 'u-2', inviteEmailSent: true }, 201); };
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => (sent && url === '/users' ? new Promise(() => {}) : answer(url, init)));
    await sendInvite();
    expect(leavingAsks()).toBe(true);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/users')).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId('invite-email-input')).toBeNull());
    expect(leavingAsks()).toBe(false);
  });

  it('a partner session sends it', async () => {
    await sendInvite();
    expect(await inviteBody()).toMatchObject({ orgAccess: 'all' });
  });

  it('a refused invite says why', async () => {
    const error = 'The account changed while the invite was being processed. Try again.';
    inviteAnswer = () => json({ code: 'CONFLICT', error }, 409);
    await sendInvite();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: error })));
  });
});

describe('UsersPage — the invitation says what a role is for', () => {
  it('hands the description that the server sends to the form', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      url === '/users/roles'
        ? json({ data: [
            { id: 'role-a', name: 'Admin', scope: 'partner', description: 'Full access to partner and all organizations' },
            { id: 'role-b', name: 'Viewer', scope: 'partner', description: null },
          ] })
        : answer(url, init));
    await openPage();
    fireEvent.click(screen.getByTestId('user-list-invite'));
    await screen.findByRole('option', { name: 'Viewer' });
    fireEvent.change(screen.getByTestId('invite-role-select'), { target: { value: 'role-a' } });
    expect(screen.getByTestId('invite-role-description')).toHaveTextContent('Full access to partner and all organizations');
    fireEvent.change(screen.getByTestId('invite-role-select'), { target: { value: 'role-b' } });
    expect(screen.queryByTestId('invite-role-description')).toBeNull();
  });
});

describe('UsersPage — windows are dialogs', () => {
  const escape = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Escape' });

  it.each([
    ['user-edit-u-1', 'usersPage.edit.title'],
    ['user-remove-u-1', 'usersPage.remove.title'],
    ['user-reset-mfa-u-1', 'usersPage.resetMfa.title'],
  ])('%s: takes the focus, closes on Escape and gives the focus back', async (action, title) => {
    await openPage();
    openMenu('user-menu-u-1');
    const control = screen.getByTestId(action);
    const opener = control.closest('[role="menu"]') ? screen.getByTestId('user-menu-u-1') : control;
    control.focus();
    fireEvent.click(control);
    const dialog = screen.getByRole('dialog', { name: i18n.t(`settings:${title}`) });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    escape(dialog);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('a role that is not in the list is shown, and saving does not replace it', async () => {
    const onlyViewer = ROLES.filter(role => role.id === 'role-b');
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      url === '/users/roles' ? json({ data: onlyViewer.map(role => ({ ...role, scope: 'partner' })) }) : answer(url, init));
    await openPage();
    fireEvent.click(screen.getByTestId('user-edit-u-1'));
    const role = await screen.findByLabelText<HTMLSelectElement>(/^Role$/);
    await screen.findByRole('option', { name: 'Viewer' });
    expect(role.selectedOptions[0]).toHaveTextContent('Admin');
    fireEvent.submit(role.closest('form')!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/users/u-1'))).toEqual([]);
  });

  it('Escape asks before a changed role is lost', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('user-edit-u-1'));
    const dialog = screen.getByRole('dialog');
    const role = await within(dialog).findByLabelText(/^Role$/);
    await within(dialog).findByRole('option', { name: 'Viewer' });
    fireEvent.change(role, { target: { value: 'role-b' } });
    escape(dialog);
    expect(role).toHaveValue('role-b');
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/role'))).toBe(false);
  });

  it('says before and after a role change that the user is signed out', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('user-edit-u-1'));
    const role = screen.getByLabelText(/^Role$/);
    await screen.findByRole('option', { name: 'Viewer' });
    expect(role).toHaveAccessibleDescription(/signs this user out everywhere/);
    fireEvent.change(role, { target: { value: 'role-b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: expect.stringMatching(/signed out everywhere/) }),
      ),
    );
  });
});
