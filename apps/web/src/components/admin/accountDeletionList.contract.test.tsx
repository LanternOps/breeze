/**
 * What the page of the deletion requests asks the server for, what its rows
 * offer and where they lead. Written on the list before it became the shared
 * one; it holds for both.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_NAME_KEYS } from '@/lib/palettePages';
import { useAuthStore } from '@/stores/auth';
import AccountDeletionRequestsList from './AccountDeletionRequestsList';
import { adminRow, columnNames } from './adminListTestKit';
import { answer, deletionRequest } from './adminPagesTestServer';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const PATH = '/admin/account-deletion-requests';
const row = { ...deletionRequest, requestId: 'r1' };
const requests = () => fetchMock.mock.calls
  .map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`)
  .filter((line) => line.includes(PATH));

beforeEach(() => {
  window.history.replaceState(null, '', PATH);
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchMock.mockReset().mockImplementation(async () => answer({ requests: [row], total: 1, limit: 50, offset: 0 }));
});

describe('the page of the deletion requests', () => {
  it('opens with the pending ones, which the number in the menu counts, and asks once', async () => {
    render(<AccountDeletionRequestsList />);
    await adminRow('Example Person');
    expect(requests()).toEqual([`GET ${PATH}?status=pending&limit=50&offset=0`]);
    expect(screen.getByLabelText('Filter by status')).toHaveValue('pending');
  });

  it.each(['processing', 'cancelled', 'completed'])('asks for the %s ones from the first page', async (status) => {
    render(<AccountDeletionRequestsList />);
    await adminRow('Example Person');
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: status } });
    await waitFor(() => expect(requests().at(-1)).toBe(`GET ${PATH}?status=${status}&limit=50&offset=0`));
  });

  it('shows six facts of a request in this order, and leads to it', async () => {
    render(<AccountDeletionRequestsList />);
    const line = await adminRow('Example Person');
    expect(columnNames()).toEqual(['User', 'Requested', 'Process by', 'Reason', 'Status']);
    expect(line).toHaveTextContent('person@example.com');
    expect(line).toHaveTextContent('Leaving');
    expect(line).toHaveTextContent('Pending');
    expect(within(line).getByRole('link', { name: /^Review/ })).toHaveAttribute('href', `${PATH}/r1`);
  });

  it('says that no reason was given', async () => {
    fetchMock.mockImplementation(async () => answer({ requests: [{ ...row, reason: null }], total: 1 }));
    render(<AccountDeletionRequestsList />);
    expect(await adminRow('Example Person')).toHaveTextContent('No reason given');
  });

  it('names the permission to a person without it, and shows no request', async () => {
    fetchMock.mockImplementation(async () => answer({ error: 'Forbidden' }, 403));
    render(<AccountDeletionRequestsList />);
    expect(await screen.findByText('Not allowed')).toBeInTheDocument();
    expect(screen.getByText('users:write')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('says for which state there is none', async () => {
    fetchMock.mockImplementation(async () => answer({ requests: [], total: 0 }));
    render(<AccountDeletionRequestsList />);
    expect(await screen.findByText('No requests with the status “Pending”')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'completed' } });
    expect(await screen.findByText('No requests with the status “Completed”')).toBeInTheDocument();
    expect(screen.getByText("You're all caught up.")).toBeInTheDocument();
  });

  it('shows what the server said, and reads again', async () => {
    fetchMock.mockImplementationOnce(async () => answer({ error: 'The database is down' }, 500));
    render(<AccountDeletionRequestsList />);
    expect(await screen.findByText('The database is down')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    await adminRow('Example Person');
    expect(requests()).toHaveLength(2);
  });

  it('is where the command palette leads', () => {
    expect(PAGE_NAME_KEYS[PATH]).toBeDefined();
  });
});
