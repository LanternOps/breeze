import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import AccountDeletionRequestsList from './AccountDeletionRequestsList';
import { adminRow, columnNames } from './adminListTestKit';
import { answer, hold } from './adminPagesTestServer';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const PATH = '/admin/account-deletion-requests';

function request(n: number, orgId: string | null = null) {
  return {
    requestId: `r${n}`, status: 'pending', requestedAt: '2026-12-01T00:00:00Z', processBy: '2026-12-31T00:00:00Z',
    processedAt: null, processedBy: null, reason: null, adminNote: null, orgId,
    user: { id: `u${n}`, email: `u${n}@example.test`, name: `Member ${n}`, joinedAt: null },
  };
}

/** A server that holds `held.count` requests and pages over them. */
function serve(held: { count: number }, make = request) {
  fetchMock.mockImplementation(async (url: string) => {
    const params = new URL(url, 'http://x').searchParams;
    const limit = Number(params.get('limit'));
    const offset = Number(params.get('offset'));
    const all = Array.from({ length: held.count }, (_, i) => make(i + 1));
    return answer({ requests: all.slice(offset, offset + limit), total: held.count, limit, offset });
  });
}

const press = (part: string) => fireEvent.click(screen.getByTestId(`deletion-requests-${part}`));
const range = () => screen.getByTestId('deletion-requests-pager-range');
const filterBy = (status: string) => fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: status } });
const reads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(PATH));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', PATH);
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true } as never);
  fetchMock.mockReset();
});

describe('the mail address of a deletion request', () => {
  it('breaks at the @ before it breaks inside a word', async () => {
    serve({ count: 1 });
    render(<AccountDeletionRequestsList />);
    const mail = within(await adminRow('Member 1')).getByText('u1@example.test');
    expect(mail.innerHTML).toBe('u1<wbr>@example<wbr>.test');
    expect(mail).toHaveClass('break-words');
    expect(mail).not.toHaveClass('break-all');
  });
});

describe('the pages of the deletion requests', () => {
  it('say how many requests there are and reach the last one', async () => {
    serve({ count: 60 });
    render(<AccountDeletionRequestsList />);
    await adminRow('Member 50');
    expect(range()).toHaveTextContent('1–50 of 60');
    press('pager-next');
    await adminRow('Member 60');
    expect(range()).toHaveTextContent('51–60 of 60');
    expect(screen.getByTestId('deletion-requests-pager-next')).toHaveAttribute('aria-disabled', 'true');
  });

  it('go back to the last one that has requests when the open page has none left', async () => {
    const held = { count: 51 };
    serve(held);
    render(<AccountDeletionRequestsList />);
    await adminRow('Member 50');
    press('pager-next');
    await adminRow('Member 51');
    held.count = 50;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await adminRow('Member 50');
    await waitFor(() => expect(range()).toHaveTextContent('1–50 of 50'));
  });

  it('a late answer for the filter before changes neither the rows nor the page', async () => {
    serve({ count: 120 });
    render(<AccountDeletionRequestsList />);
    await adminRow('Member 50');
    press('pager-next');
    await adminRow('Member 100');
    const late = hold(fetchMock, `${PATH}?status=pending`);
    press('pager-next');
    await waitFor(() => expect(late).toHaveLength(1));
    filterBy('completed');
    await adminRow('Member 50');
    await act(async () => late[0]!.answer({ requests: [], total: 51, limit: 50, offset: 100 }));
    expect(range()).toHaveTextContent('1–50 of 120');
    expect(reads().at(-1)).toBe(`${PATH}?status=completed&limit=50&offset=0`);
  });

  it('stand in the address with the state and the size, so that a copied link opens the same', async () => {
    serve({ count: 120 });
    const first = render(<AccountDeletionRequestsList />);
    await adminRow('Member 50');
    filterBy('completed');
    await waitFor(() => expect(reads().at(-1)).toContain('status=completed'));
    await adminRow('Member 50');
    press('pager-next');
    await adminRow('Member 100');
    expect(window.location.hash).toContain('class=completed');
    expect(window.location.hash).toContain('page=2');
    first.unmount();
    fetchMock.mockClear();
    render(<AccountDeletionRequestsList />);
    await adminRow('Member 100');
    expect(reads()).toEqual([`${PATH}?status=completed&limit=50&offset=50`]);
    expect(screen.getByLabelText('Filter by status')).toHaveValue('completed');
  });

  it('a state in the address that does not exist opens the pending ones', async () => {
    window.history.replaceState(null, '', `${PATH}#class=everything`);
    serve({ count: 1 });
    render(<AccountDeletionRequestsList />);
    await adminRow('Member 1');
    expect(reads()).toEqual([`${PATH}?status=pending&limit=50&offset=0`]);
    expect(screen.getByLabelText('Filter by status')).toHaveValue('pending');
  });
});

describe('the list of the deletion requests', () => {
  it('opens the request from the name of the person, also on a phone', async () => {
    serve({ count: 1 });
    render(<AccountDeletionRequestsList />);
    const row = await adminRow('Member 1');
    expect(within(row).getByRole('link', { name: 'Member 1' })).toHaveAttribute('href', `${PATH}/r1`);
    const card = screen.getByTestId('deletion-requests-cards-card-r1');
    expect(within(card).getByRole('link', { name: 'Member 1' })).toHaveAttribute('href', `${PATH}/r1`);
    expect(within(card).getByRole('link', { name: 'Review the request of Member 1' })).toHaveAttribute('href', `${PATH}/r1`);
    for (const label of ['Requested', 'Process by', 'Reason', 'Status']) expect(card).toHaveTextContent(label);
  });

  it('offers no order and no search, which the server could give for one page only', async () => {
    serve({ count: 60 });
    render(<AccountDeletionRequestsList />);
    await adminRow('Member 1');
    expect(screen.queryByTestId('deletion-requests-table-sort-user')).toBeNull();
    expect(screen.getByTestId('deletion-requests-table-sort-disabled-user')).toHaveTextContent('newest first');
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /select/i })).toBeNull();
  });

  it('names the organization of each request where a person has several', async () => {
    useOrgStore.setState({ organizations: [{ id: 'o1', name: 'First Customer' }, { id: 'o2', name: 'Second Customer' }] } as never);
    serve({ count: 1 }, (n) => request(n, 'o2'));
    render(<AccountDeletionRequestsList />);
    const row = await adminRow('Member 1');
    expect(columnNames()).toEqual(['User', 'Organization', 'Requested', 'Process by', 'Reason', 'Status']);
    expect(within(row).getByRole('link', { name: 'Second Customer' })).toHaveAttribute('href', '/organizations/o2');
  });

  it('keeps the rows while Refresh reads, and after a Refresh that failed', async () => {
    serve({ count: 1 });
    render(<AccountDeletionRequestsList />);
    await adminRow('Member 1');
    const held = hold(fetchMock, PATH);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(held).toHaveLength(1));
    await adminRow('Member 1');
    await act(async () => held[0]!.fail());
    await adminRow('Member 1');
    expect(screen.getByTestId('deletion-requests-stale')).toBeInTheDocument();
  });

  it('Refresh reads again after a first read that failed', async () => {
    serve({ count: 1 });
    fetchMock.mockImplementationOnce(async () => answer({ error: 'Down' }, 500));
    render(<AccountDeletionRequestsList />);
    await screen.findByText('Down');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await adminRow('Member 1');
    expect(screen.queryByText('Down')).toBeNull();
  });

  it('a request of a person who is gone can still be opened', async () => {
    serve({ count: 1 }, (n) => ({ ...request(n), user: null as never }));
    render(<AccountDeletionRequestsList />);
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('link', { name: 'Review the request' })).toHaveAttribute('href', `${PATH}/r1`);
  });
});
