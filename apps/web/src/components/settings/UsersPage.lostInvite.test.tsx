import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import UsersPage from './UsersPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: object) => unknown) => sel({
    user: { id: 'me', permissions: [{ resource: '*', action: '*' }] },
    tokens: null,
  }), { getState: () => ({ user: { id: 'me' } }) }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel: (s: { organizations: unknown[] }) => unknown) => sel({ organizations: [] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const toast = vi.mocked(showToast);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const EMAIL = 'new.person@example.com';
const person = (inviteMail: string | null) => ({ id: 'u9', name: 'New Person', email: EMAIL, roleId: 'role-1', roleName: 'Technician', status: 'invited', inviteMail });

/** What the server holds, and what comes back from it. */
let list: object[];
let listFails: boolean;
let invite: () => Promise<Response>;
const calls = (path: string, method = 'GET') => fetchMock.mock.calls.filter(([url, init]) => url === path && (init?.method ?? 'GET') === method).length;

async function sendInvite() {
  render(<UsersPage />);
  fireEvent.click(await screen.findByRole('button', { name: /invite/i }));
  fireEvent.change(await screen.findByTestId('invite-name-input'), { target: { value: 'New Person' } });
  fireEvent.change(screen.getByTestId('invite-email-input'), { target: { value: EMAIL } });
  await screen.findByRole('option', { name: 'Technician' });
  fireEvent.change(screen.getByTestId('invite-role-select'), { target: { value: 'role-1' } });
  fireEvent.click(screen.getByTestId('invite-submit'));
  await waitFor(() => expect(calls('/users/invite', 'POST')).toBe(1));
}

describe('UsersPage: an invitation without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    list = [];
    listFails = false;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/users/invite') return invite();
      if (url === '/users/roles') return json({ data: [{ id: 'role-1', name: 'Technician', scope: 'partner' }] });
      if (url === '/users' && !init?.method) return listFails ? json({}, 503) : json({ data: list });
      return json({});
    });
  });

  it.each([
    ['sent', 'success', /is in the list, and the invitation email was sent/],
    ['pending', 'success', /invitation email is on its way/],
    ['not_sent', 'warning', /invitation email was not sent/],
    [null, 'warning', /not known whether an invitation email was sent/],
  ])('lost after the server: says that the person is there, and what is known of the mail (%s)', async (mail, type, words) => {
    invite = async () => { list = [person(mail)]; throw new TypeError('Failed to fetch'); };
    await sendInvite();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type, message: expect.stringMatching(words) }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('invite-user-modal')).toBeNull();
    expect(calls('/users/invite', 'POST')).toBe(1);
  });

  it('lost before the server: keeps what was typed, says what is known, and the person can send again', async () => {
    invite = async () => { throw new TypeError('Failed to fetch'); };
    await sendInvite();
    expect(await screen.findByText(/this person is not in the list/)).toBeInTheDocument();
    expect(screen.getByTestId('invite-email-input')).toHaveValue(EMAIL);
    expect(toast).not.toHaveBeenCalled();
    invite = async () => json({ inviteEmailSent: true }, 201);
    fireEvent.click(screen.getByTestId('invite-submit'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: `Invitation sent to ${EMAIL}` }));
  });

  it('a person who came into the list after the look is found by the next press, which invites nobody', async () => {
    invite = async () => { throw new TypeError('Failed to fetch'); };
    await sendInvite();
    await screen.findByText(/this person is not in the list yet/);
    list = [person('sent')];
    fireEvent.click(screen.getByTestId('invite-submit'));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(calls('/users/invite', 'POST')).toBe(1);
  });

  it('found after the form was changed: the form stays with the change', async () => {
    invite = async () => { throw new TypeError('Failed to fetch'); };
    await sendInvite();
    await screen.findByText(/this person is not in the list yet/);
    list = [person('sent')];
    fireEvent.change(screen.getByTestId('invite-email-input'), { target: { value: 'other.person@example.com' } });
    fireEvent.click(screen.getByTestId('invite-submit'));
    expect(await screen.findByText(new RegExp(`${EMAIL} was invited as you sent it before`))).toBeInTheDocument();
    expect(screen.getByTestId('invite-email-input')).toHaveValue('other.person@example.com');
    expect(toast).not.toHaveBeenCalled();
    invite = async () => json({ inviteEmailSent: true }, 201);
    fireEvent.click(screen.getByTestId('invite-submit'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Invitation sent to other.person@example.com' }));
  });

  it('a list that may not be read any more is not read again and again', async () => {
    invite = async () => {
      const read = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) => (url === '/users' && !init?.method ? json({}, 403) : read(url, init)));
      throw new TypeError('Failed to fetch');
    };
    await sendInvite();
    await waitFor(() => expect(calls('/users')).toBe(2));
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(calls('/users')).toBe(2);
  });

  it('a person who was in the list before is no proof: nothing is said of this invitation being sent', async () => {
    list = [person('sent')];
    invite = async () => { throw new TypeError('Failed to fetch'); };
    await sendInvite();
    expect(await screen.findByText(/was in the list already/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByTestId('invite-email-input')).toHaveValue(EMAIL);
  });

  it.each([
    ['role', { roleId: 'role-2', roleName: 'Billing' }],
    ['reach', { orgAccess: 'none', orgIds: null }],
    ['organizations', { orgAccess: 'selected', orgIds: ['org-9'] }],
  ])('a person whom a colleague added meanwhile with another %s is not this invitation', async (_, other) => {
    invite = async () => { list = [{ ...person('sent'), orgAccess: 'all', ...other }]; throw new TypeError('Failed to fetch'); };
    await sendInvite();
    expect(await screen.findByText(/was in the list already/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByTestId('invite-email-input')).toHaveValue(EMAIL);
  });

  it('a gateway that gave up counts as no answer, and a list that fails holds the button until it is read', async () => {
    invite = async () => { list = [person('sent')]; listFails = true; return new Response('<html>', { status: 504 }); };
    await sendInvite();
    expect(await screen.findByText(/the list could not be read/)).toBeInTheDocument();
    expect(screen.getByTestId('invite-email-input')).toBeDisabled();
    expect(screen.getByTestId('invite-cancel')).toBeEnabled();
    expect(screen.getByTestId('invite-submit')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('invite-submit')).toHaveAccessibleDescription(/No answer came back/);
    fireEvent.click(screen.getByTestId('invite-submit'));
    await act(async () => {});
    expect(calls('/users/invite', 'POST')).toBe(1);
    listFails = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('invite-user-modal')).toBeNull();
  });

  it('closed while it is not known: says so once, and reads the list again', async () => {
    invite = async () => { listFails = true; throw new TypeError('Failed to fetch'); };
    await sendInvite();
    await screen.findByText(/the list could not be read/);
    const reads = calls('/users');
    fireEvent.click(screen.getByTestId('invite-cancel'));
    expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/not known whether the invitation to new\.person@example\.com was sent/) }]]);
    await waitFor(() => expect(calls('/users')).toBe(reads + 1));
  });

  it('a refusal stays as it was: its reason, and no second read', async () => {
    invite = async () => json({ error: 'User already exists in this scope' }, 409);
    await sendInvite();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'User already exists in this scope' }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(calls('/users')).toBe(1);
    expect(screen.queryByTestId('invite-error')).toBeNull();
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    invite = () => new Promise((resolve) => { answer = resolve; });
    await sendInvite();
    expect(screen.getByTestId('invite-submit')).toBeDisabled();
    expect(screen.queryByTestId('invite-error')).toBeNull();
    await act(async () => answer(json({ inviteEmailSent: true }, 201)));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: `Invitation sent to ${EMAIL}` }));
  });
});
