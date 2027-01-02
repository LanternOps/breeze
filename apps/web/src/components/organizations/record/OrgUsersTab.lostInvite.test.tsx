import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import OrgUsersTab from './OrgUsersTab';

vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast: toast }));
vi.mock('@/lib/fullPartnerAccess', () => ({ useFullPartnerAccess: () => true }));
vi.mock('@/lib/permissions', async (orig) => ({ ...(await orig<typeof import('@/lib/permissions')>()), usePermissions: () => ({ permissions: [], can: () => true }) }));

const USERS = '/orgs/org-1/users';
const EMAIL = 'new.person@example.com';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const person = (over: object = {}) => ({ id: 'u9', name: 'New Person', email: EMAIL, roleId: 'role-1', roleName: 'Viewer', status: 'invited', inviteMail: 'sent', siteIds: null, ...over });
let list: object[];
let listFails: boolean;
let invite: () => Promise<Response>;
const orgFetch = vi.fn(async (path: string, init?: RequestInit) => {
  if (init?.method === 'POST') return invite();
  if (path === USERS) return listFails ? json({}, 503) : json({ data: list });
  if (path === '/roles') return json({ data: [{ id: 'role-1', name: 'Viewer', scope: 'organization' }] });
  return json({ data: [] });
});
const posts = () => orgFetch.mock.calls.filter(([, init]) => init?.method === 'POST').length;
const reads = () => orgFetch.mock.calls.filter(([path, init]) => path === USERS && !init?.method).length;
const press = () => fireEvent.click(screen.getByTestId('invite-submit'));

async function send() {
  render(<OrgUsersTab orgId="org-1" orgName="Example" orgFetch={orgFetch as never} keepFocus={vi.fn()} />);
  fireEvent.click(await screen.findByTestId('org-users-empty-invite'));
  fireEvent.change(await screen.findByTestId('invite-name-input'), { target: { value: 'New Person' } });
  fireEvent.change(screen.getByTestId('invite-email-input'), { target: { value: EMAIL } });
  await screen.findByRole('option', { name: 'Viewer' });
  fireEvent.change(screen.getByTestId('invite-role-select'), { target: { value: 'role-1' } });
  press();
  await waitFor(() => expect(posts()).toBe(1));
}

describe('OrgUsersTab: an invitation without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    list = [];
    listFails = false;
    useAuthStore.setState({ user: { id: 'me', email: 'me@example.com' } as never });
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ data: [], pagination: { page: 1, limit: 100, total: 0 } }));
  });

  it('lost after the server: says that the person is there, and closes', async () => {
    invite = async () => { list = [person()]; throw new TypeError('Failed to fetch'); };
    await send();
    await waitFor(() => expect(screen.queryByTestId('invite-user-modal')).toBeNull());
    expect(toast.mock.calls).toEqual([[{ type: 'success', message: expect.stringMatching(/is in the list, and the invitation email was sent/) }]]);
    expect((await screen.findAllByText('New Person')).length).toBeGreaterThan(0);
  });

  it('lost before the server: keeps the text, and can be sent again', async () => {
    invite = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    expect(await screen.findByText(/this person is not in the list yet/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    invite = async () => json({ inviteEmailSent: true }, 201);
    press();
    await waitFor(() => expect(screen.queryByTestId('invite-user-modal')).toBeNull());
    expect(posts()).toBe(2);
  });

  it.each([['role', { roleId: 'role-2' }], ['sites', { siteIds: ['site-a'] }]])('a person with another %s is not this invitation', async (_, other) => {
    invite = async () => { list = [person(other)]; throw new TypeError('Failed to fetch'); };
    await send();
    expect(await screen.findByText(/was in the list already/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('a list that fails holds the button; closed then, the page says so once and reads again', async () => {
    invite = async () => { listFails = true; return new Response('<html>', { status: 504 }); };
    await send();
    expect(await screen.findByText(/the list could not be read/)).toBeInTheDocument();
    expect(screen.getByTestId('invite-submit')).toHaveAttribute('aria-disabled', 'true');
    press();
    await act(async () => {});
    expect(posts()).toBe(1);
    const before = reads();
    fireEvent.click(screen.getByTestId('invite-cancel'));
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/not known whether the invitation/) }]]);
  });

  it('a refusal stays as it was', async () => {
    invite = async () => json({ error: 'The role is gone' }, 409);
    await send();
    expect(await screen.findByTestId('invite-error')).toHaveTextContent('The role is gone');
    expect(toast).not.toHaveBeenCalled();
    expect(screen.queryByTestId('invite-look-again')).toBeNull();
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    invite = () => new Promise((resolve) => { answer = resolve; });
    await send();
    expect(screen.getByTestId('invite-submit')).toBeDisabled();
    await act(async () => answer(json({ inviteEmailSent: true }, 201)));
    await waitFor(() => expect(screen.queryByTestId('invite-user-modal')).toBeNull());
  });
});
