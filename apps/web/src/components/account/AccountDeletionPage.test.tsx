import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ hasPassword: undefined as boolean | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (pick: (s: unknown) => unknown) => pick({ user: { name: 'Test User', email: 'user@example.com', hasPassword: session.hasPassword } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import AccountDeletionPage from './AccountDeletionPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { applyLocale } from '@/lib/i18n';

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: async () => payload }) as unknown as Response;
const request = { requestId: 'req-1', status: 'pending', requestedAt: '2026-03-05T12:00:00.000Z', processBy: '2026-04-04T12:00:00.000Z', reason: null };
const URL = '/auth/account-deletion-request';
const gets = () => fetchMock.mock.calls.filter(([, init]) => !init?.method);

function serve(pending: unknown, change?: () => Response | Promise<Response>) {
  fetchMock.mockImplementation(async (_url, init) => (init?.method && change ? change() : answer({ pending })));
}
async function fillAndSubmit() {
  fireEvent.change(await screen.findByLabelText('Confirm your password'), { target: { value: 'secret' } });
  fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: 'delete' } });
  fireEvent.change(screen.getByLabelText('Reason (optional)'), { target: { value: ' moving on ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Request account deletion' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  session.hasPassword = undefined;
});
afterEach(() => applyLocale('en'));

describe('AccountDeletionPage', () => {
  it('writes the dates of a waiting request in the language of the page', async () => {
    await applyLocale('de-DE');
    serve(request);
    render(<AccountDeletionPage />);
    expect(await screen.findByText('5. März 2026')).toBeInTheDocument();
    expect(screen.getAllByText('4. April 2026')).toHaveLength(2);
  });

  it('says that the status could not be read, and offers no form for a second request', async () => {
    fetchMock.mockResolvedValueOnce(answer({}, 500));
    serve(request);
    render(<AccountDeletionPage />);
    expect(await screen.findByText('Unable to load your account status.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Confirm your password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Deletion request received')).toBeInTheDocument();
  });

  it('submits the request and shows what was received', async () => {
    serve(null, () => {
      serve(request);
      return answer(request, 201);
    });
    render(<AccountDeletionPage />);
    await fillAndSubmit();
    expect(await screen.findByText('Deletion request received')).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(url).toBe(URL);
    expect(JSON.parse(String(init!.body))).toEqual({ password: 'secret', reason: 'moving on' });
  });

  it('keeps what was typed when the request is refused, and says why beside the form', async () => {
    serve(null, () => answer({ error: 'Invalid password' }, 400));
    render(<AccountDeletionPage />);
    await fillAndSubmit();
    expect((await screen.findByText(/Invalid password/)).closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByLabelText('Reason (optional)')).toHaveValue(' moving on ');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('names no browser error when no answer came, and looks whether the request arrived', async () => {
    serve(null, () => Promise.reject(new Error('Failed to fetch')));
    render(<AccountDeletionPage />);
    await fillAndSubmit();
    expect((await screen.findByText(/We could not submit your request\. Please try again\./)).closest('[role="alert"]')).not.toBeNull();
    await waitFor(() => expect(gets()).toHaveLength(2));
  });

  it('shows only the request, and forgets the password, when it arrived although its answer was lost', async () => {
    serve(null, () => {
      serve(request, () => {
        serve(null);
        return Promise.reject(new Error('Failed to fetch'));
      });
      return Promise.reject(new Error('Failed to fetch'));
    });
    render(<AccountDeletionPage />);
    await fillAndSubmit();
    expect(await screen.findByText('Deletion request received')).toBeInTheDocument();
    expect(screen.queryByText('We could not submit your request. Please try again.')).toBeNull();
    // The cancellation arrives without its answer as well: "none waiting" could also
    // mean approved, so the request stays until the server says which.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel deletion request' }));
    expect((await screen.findByText(/We could not cancel your request\./)).closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByLabelText('Confirm your password')).toBeNull();
    serve(null, () => answer({ error: 'Cannot cancel a request in status "cancelled"' }, 409));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel deletion request' }));
    expect(await screen.findByLabelText('Confirm your password')).toHaveValue('');
    expect(screen.queryAllByRole('alert').map((el) => el.textContent).join('')).toBe('');
  });

  it('a status read before the request was sent does not take the request away again', async () => {
    serve(null);
    render(<AccountDeletionPage />);
    await screen.findByLabelText('Confirm your password');
    let older: (r: Response) => void = () => {};
    fetchMock.mockImplementation((_url, init) => (init?.method ? Promise.reject(new Error('Failed to fetch')) : new Promise((resolve) => { older = resolve; })));
    await fillAndSubmit();
    await waitFor(() => expect(gets()).toHaveLength(2));
    await screen.findByText(/could not submit your request/);
    serve(request, () => answer(request, 201));
    fireEvent.click(screen.getByRole('button', { name: 'Request account deletion' }));
    await screen.findByText('Deletion request received');
    await act(async () => older(answer({ pending: null })));
    expect(screen.getByText('Deletion request received')).toBeInTheDocument();
  });

  it('cancels a waiting request and says so', async () => {
    serve(request, () => {
      serve(null);
      return answer({ ...request, status: 'cancelled' });
    });
    render(<AccountDeletionPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion request' }));
    expect(await screen.findByLabelText('Confirm your password')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`${URL}/req-1`, expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) }));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Your deletion request was cancelled.' }));
  });

  it('shows an approved request that can no longer be cancelled, and offers no new one', async () => {
    serve(request, () => {
      serve(null);
      return answer({ error: 'Cannot cancel a request in status "processing"' }, 409);
    });
    render(<AccountDeletionPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion request' }));
    expect(await screen.findByText('Deletion request approved')).toBeInTheDocument();
    expect(screen.getByText(/can no longer be cancelled/)).toBeInTheDocument();
    expect(screen.getByText('req-1')).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Cancel deletion request' })).toBeNull();
    expect(screen.queryByLabelText('Confirm your password')).toBeNull();
  });

  it('offers the form again when somebody else cancelled the request', async () => {
    serve(request, () => {
      serve(null);
      return answer({ error: 'Cannot cancel a request in status "cancelled"' }, 409);
    });
    render(<AccountDeletionPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion request' }));
    expect(await screen.findByLabelText('Confirm your password')).toBeInTheDocument();
  });

  it('keeps the request, with the refusal, when a conflict does not say its status', async () => {
    serve(request, () => {
      serve(null);
      return answer({ error: 'Conflict' }, 409);
    });
    render(<AccountDeletionPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion request' }));
    expect((await screen.findByText(/Conflict/)).closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByText('Deletion request received')).toBeInTheDocument();
    expect(screen.queryByLabelText('Confirm your password')).toBeNull();
  });
});

describe('AccountDeletionPage for an account without a password', () => {
  const WHOM = 'Your account has no password because you sign in through single sign-on, so this page cannot confirm the request. Ask an administrator to delete your account.';

  it('says whom to ask in place of a form that asks for a password', async () => {
    session.hasPassword = false;
    serve(null);
    render(<AccountDeletionPage />);
    expect(await screen.findByText(WHOM)).toBeInTheDocument();
    expect(screen.queryByLabelText('Confirm your password')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request account deletion' })).toBeNull();
    // Nothing on the page speaks of a request that cannot be made here.
    expect(screen.queryByText(/Submitting a deletion request/)).toBeNull();
  });

  it('still shows a request that is waiting, and lets the person cancel it', async () => {
    session.hasPassword = false;
    serve(request);
    render(<AccountDeletionPage />);
    expect(await screen.findByRole('button', { name: 'Cancel deletion request' })).toBeInTheDocument();
    expect(screen.queryByText(WHOM)).toBeNull();
  });

  it.each([true, undefined])('keeps the form while hasPassword is %s', async (hasPassword) => {
    session.hasPassword = hasPassword;
    serve(null);
    render(<AccountDeletionPage />);
    expect(await screen.findByLabelText('Confirm your password')).toBeInTheDocument();
    expect(screen.queryByText(WHOM)).toBeNull();
  });
});

describe('AccountDeletionPage says its result by focus', () => {
  it('on the request that was received', async () => {
    serve(null, () => {
      serve(request);
      return answer(request, 201);
    });
    const user = userEvent.setup();
    render(<AccountDeletionPage />);
    await user.type(await screen.findByLabelText('Confirm your password'), 'secret');
    await user.type(screen.getByLabelText(/to confirm/), 'DELETE');
    screen.getByRole('button', { name: 'Request account deletion' }).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: 'Deletion request received' })).toHaveFocus();
  });

  it('not on a request that was there when the page opened', async () => {
    serve(request);
    render(<AccountDeletionPage />);
    expect(await screen.findByRole('heading', { name: 'Deletion request received' })).not.toHaveFocus();
  });

  it.each([
    ['cancelled', () => answer({ ...request, status: 'cancelled' }), 'Delete your account'],
    ['approved meanwhile', () => answer({ error: 'Cannot cancel a request in status "processing"' }, 409), 'Deletion request approved'],
  ])('on a heading when the request was %s', async (_what, reply, title) => {
    serve(request, () => {
      serve(null);
      return reply();
    });
    const user = userEvent.setup();
    render(<AccountDeletionPage />);
    (await screen.findByRole('button', { name: 'Cancel deletion request' })).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('heading', { name: title })).toHaveFocus());
  });
});
