import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authMocks = vi.hoisted(() => ({
  apiAcceptInvite: vi.fn(),
  fetchAndApplyPreferences: vi.fn(),
  login: vi.fn(),
}));

// `apiPreviewInvite` is the real one: the page reads the status out of its answer.
vi.mock('../../stores/auth', async (importOriginal) => ({
  apiPreviewInvite: (await importOriginal<typeof import('../../stores/auth')>()).apiPreviewInvite,
  apiAcceptInvite: authMocks.apiAcceptInvite,
  fetchAndApplyPreferences: authMocks.fetchAndApplyPreferences,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: {
    getState: () => ({ login: authMocks.login }),
  },
}));

vi.mock('../../lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

import AcceptInvitePage from './AcceptInvitePage';

const fetchMock = vi.fn<typeof fetch>();
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const PERSON = { email: 'invitee@example.com', name: 'Test User', orgName: 'Acme' };
const field = () => screen.findByLabelText('New password');
async function accept(password = 'Password1') {
  fireEvent.change(await field(), { target: { value: password } });
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Set password & sign in' }));
}

describe('AcceptInvitePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => answer(PERSON));
    window.history.replaceState({}, '', '/accept-invite?token=invite-token&utm_source=email');
  });

  it('scrubs the invite token before previewing it', async () => {
    fetchMock.mockImplementation(async () => {
      expect(window.location.href).not.toContain('invite-token');
      return answer(PERSON);
    });
    render(<AcceptInvitePage />);

    expect(await screen.findByText('invitee@example.com')).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({ token: 'invite-token' });
    expect(window.location.pathname).toBe('/accept-invite');
    expect(window.location.search).toBe('?utm_source=email');
  });

  it('asks for no password before it knows whether the invitation is good', async () => {
    let arrive!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    render(<AcceptInvitePage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByLabelText('New password')).toBeNull();
    arrive(answer(PERSON));
    expect(await field()).toBeInTheDocument();
  });

  it('says that the invitation is invalid, without asking for a password (404)', async () => {
    fetchMock.mockImplementation(async () => answer({ error: 'invalid_or_expired' }, 404));
    render(<AcceptInvitePage />);
    expect(await screen.findByRole('heading', { name: "This link doesn't work" })).toBeInTheDocument();
    expect(screen.queryByLabelText('New password')).toBeNull();
    // The server answers the same for an invitation that the person has accepted.
    expect(screen.getByText(/was already used\. If you already set your password, sign in\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/login');
  });

  it('says that the invitation can no longer be used and leads to the sign-in, without claiming that a password was set (410)', async () => {
    fetchMock.mockImplementation(async () => answer({ error: 'already_accepted' }, 410));
    render(<AcceptInvitePage />);
    expect(await screen.findByRole('heading', { name: 'This invitation can no longer be used' })).toBeInTheDocument();
    expect(screen.getByText('If you already accepted it, sign in. Otherwise, ask your administrator to send a new invitation.')).toBeInTheDocument();
    expect(screen.queryByLabelText('New password')).toBeNull();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it.each([
    ['too many requests', async () => answer({ error: 'rate_limited' }, 429)],
    ['an unavailable service', async () => answer({ error: 'unavailable' }, 503)],
    ['no connection', async () => { throw new TypeError('Failed to fetch'); }],
  ])('keeps the form and offers Retry after %s', async (_title, failure) => {
    fetchMock.mockImplementation(failure);
    render(<AcceptInvitePage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Your invitation could not be checked');
    fireEvent.change(await field(), { target: { value: 'Password1' } });

    fetchMock.mockImplementation(async () => answer(PERSON));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('invitee@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    // What was typed stays.
    expect(await field()).toHaveValue('Password1');
  });

  it('shows the panel when a retry finds the invitation dead', async () => {
    fetchMock.mockImplementationOnce(async () => answer({}, 503)).mockImplementation(async () => answer({}, 404));
    render(<AcceptInvitePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: "This link doesn't work" })).toBeInTheDocument();
    expect(screen.queryByLabelText('New password')).toBeNull();
  });

  it.each([
    [404, "This link doesn't work"],
    [410, 'This invitation can no longer be used'],
  ])('looks again when accepting is refused, and replaces the form on %i', async (status, title) => {
    authMocks.apiAcceptInvite.mockResolvedValue({ success: false, error: 'Refused' });
    render(<AcceptInvitePage />);
    await field();
    fetchMock.mockImplementation(async () => answer({}, status));
    await accept();
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.queryByLabelText('New password')).toBeNull();
  });

  it('keeps the form with the reason when the invitation itself is still good', async () => {
    authMocks.apiAcceptInvite.mockResolvedValue({ success: false, error: 'Too many attempts. Please try again later.' });
    render(<AcceptInvitePage />);
    await accept();
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts. Please try again later.');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('New password')).toHaveValue('Password1');
  });

  it('shows the form with Retry when the answer about the invitation does not come', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(() => new Promise(() => {}));
      render(<AcceptInvitePage />);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByRole('alert')).toHaveTextContent('Your invitation could not be checked');
      expect(screen.getByLabelText('New password')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores an older answer about the invitation once the password is sent', async () => {
    fetchMock.mockImplementationOnce(async () => answer({}, 503));
    render(<AcceptInvitePage />);
    await field();
    let arrive!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    authMocks.apiAcceptInvite.mockResolvedValue({ success: true });
    await accept();
    await waitFor(() => expect(authMocks.apiAcceptInvite).toHaveBeenCalled());
    await act(async () => arrive(answer({}, 404)));
    expect(screen.queryByRole('heading', { name: "This link doesn't work" })).toBeNull();
  });

  it('draws the loading state on the server', () => {
    expect(renderToString(<AcceptInvitePage />)).toContain('aria-busy="true"');
  });
});
