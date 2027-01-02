import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';
import { tableScreen } from '../shared/history/tableScreen.testUtils';
import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const DANA = { id: 'u1', name: 'Dana Reed', email: 'dana@example.com' };

const entry = (id: string) => ({
  id,
  timestamp: '2026-10-01T12:00:00.000Z',
  user: { name: `Person ${id}`, email: '', role: 'user' },
  action: 'user.login',
  resource: 'Item',
  resourceType: 'user',
  details: '{}',
  changes: { before: {}, after: {} },
});

const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const listQueries = () => fetchMock.mock.calls
  .map(([url]) => String(url))
  .filter((url) => /^\/audit-logs(\/search)?\?/.test(url))
  .map((url) => new URLSearchParams(url.split('?')[1]));
const lastQuery = () => listQueries().at(-1)!;

const openPanel = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^Filters/ }));
  await screen.findByTestId('audit-date-preset-custom');
};
const apply = () => fireEvent.click(screen.getByRole('button', { name: 'Apply Filters' }));
const goBack = async (hash: string) => {
  act(() => window.history.back());
  await waitFor(() => expect(window.location.hash).toBe(hash));
};

beforeEach(() => {
  window.history.replaceState(null, '', '/audit');
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => {
    const [path, query] = String(url).split('?');
    if (path === '/api/users') return respond({ data: [DANA] });
    const page = new URLSearchParams(query).get('page');
    // A full read: only then are there more.
    const lines = Array.from({ length: 25 }, (_, i) => entry(i === 0 ? `p${page}` : `p${page}-${i}`));
    return respond({ data: lines, pagination: { total: 60, totalPages: 3 } });
  });
});

describe('the audit trail keeps its filters and length in the hash', () => {
  it('writes them, and a reload shows the same view', async () => {
    render(<AuditLogViewer />);
    await openPanel();
    fireEvent.click(screen.getByTestId('audit-date-preset-7d'));
    fireEvent.click(within(screen.getByTestId('audit-action-option-script')).getByRole('checkbox'));
    fireEvent.change(screen.getByTestId('audit-details-search'), { target: { value: 'disk & fan' } });
    fireEvent.click(screen.getByTestId('audit-user-filter-trigger'));
    await screen.findByRole('option', { name: `${DANA.name} ${DANA.email}` });
    fireEvent.change(screen.getByPlaceholderText('Search users'), { target: { value: DANA.email } });
    apply();
    await tableScreen.findByText('Person p1');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await tableScreen.findByText('Person p2');

    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#range=7d&user=u1&action=script&q=disk%20%26%20fan&page=2');
    expect(window.location.hash).not.toContain('example.com');

    cleanup();
    fetchMock.mockClear();
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person p2');
    expect(tableScreen.getByText('Person p1')).toBeInTheDocument();
    expect(listQueries().map((query) => query.get('page'))).toEqual(['1', '2']);
    const query = lastQuery();
    expect(query.get('page')).toBe('2');
    expect(query.get('userId')).toBe('u1');
    expect(query.get('action')).toBe('script');
    expect(query.get('q')).toBe('disk & fan');
    expect(query.get('from')).toBeTruthy();
    expect(screen.getByTestId('audit-filter-count')).toHaveTextContent('4');

    await openPanel();
    await waitFor(() => expect(screen.getByTestId('audit-user-filter-trigger')).toHaveTextContent(DANA.name));
    expect(screen.getByTestId('audit-date-preset-7d')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('audit-details-search')).toHaveValue('disk & fan');
  });

  it('Back shows the view before', async () => {
    window.history.replaceState(null, '', '/audit#action=script');
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person p1');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await tableScreen.findByText('Person p2');
    expect(window.location.hash).toBe('#action=script&page=2');
    fireEvent.click(screen.getByTestId('audit-clear-filters'));
    await waitFor(() => expect(screen.queryByText('Person p2')).toBeNull());

    await goBack('#action=script&page=2');
    expect(await tableScreen.findByText('Person p2')).toBeInTheDocument();
    expect(lastQuery().get('action')).toBe('script');
  });

  it('draws Clear from the colours of the theme, readable in light and dark', async () => {
    window.history.replaceState(null, '', '/audit#action=script');
    render(<AuditLogViewer />);
    const { className } = await screen.findByTestId('audit-clear-filters');
    expect(className).not.toMatch(/-rose-\d/);
    expectReadable('Clear', className, [], PANE_BASES);
  });

  it('Clear leaves no filter in the hash', async () => {
    window.history.replaceState(null, '', '/audit#range=custom&from=2026-10-01&to=2026-10-05&page=2');
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person p2');
    fireEvent.click(screen.getByTestId('audit-clear-filters'));
    await waitFor(() => expect(screen.queryByText('Person p2')).toBeNull());
    expect(window.location.hash).toBe('');
    expect(lastQuery().has('from')).toBe(false);
  });

  it('reads the present hash when another arrives while an answer is on its way', async () => {
    let finish!: (value: Response) => void;
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => (String(url).startsWith('/audit-logs') && !String(url).includes('action=')
      ? new Promise<Response>((resolve) => { finish = resolve; })
      : answer(url, init)));
    render(<AuditLogViewer />);
    await waitFor(() => expect(listQueries()).toHaveLength(1));
    act(() => { window.location.hash = '#action=script'; });
    await tableScreen.findByText('Person p1');
    await act(async () => finish(respond({ data: [entry('late')], pagination: { total: 60, totalPages: 3 } })));
    expect(screen.queryByText('Person late')).toBeNull();
    expect(tableScreen.getByText('Person p1')).toBeInTheDocument();
  });

  describe('on an organization record', () => {
    it('keeps filters and length in the address under names of its own, beside the open tab', async () => {
      window.history.replaceState(null, '', '/organizations/o1#activity&page=3&activity.action=device');
      const first = render(<AuditLogViewer orgId="o1" />);
      await tableScreen.findByText('Person p1');
      expect(lastQuery().get('action')).toBe('device');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      await tableScreen.findByText('Person p2');
      expect(window.location.hash).toBe('#activity&page=3&activity.action=device&activity.page=2');
      first.unmount();
      render(<AuditLogViewer orgId="o1" />);
      expect(await tableScreen.findByText('Person p2')).toBeInTheDocument();
      expect(lastQuery().get('action')).toBe('device');
    });

    it.each([
      ['another tab of the record', '/organizations/o1#overview', true],
      ['another page, with this one still on screen', '/devices#status=offline', false],
    ])('a late answer past the last page does not write into the address of %s', async (_what, next, unmounts) => {
      let finish!: (value: Response) => void;
      fetchMock.mockImplementation(async () => new Promise<Response>((done) => { finish = done; }));
      window.history.replaceState(null, '', '/organizations/o1#activity&activity.page=9');
      const { unmount } = render(<AuditLogViewer orgId="o1" />);
      await waitFor(() => expect(listQueries()).toHaveLength(1));
      if (unmounts) unmount();
      window.history.replaceState(null, '', next);
      await act(async () => finish(respond({ data: [], pagination: { total: 60, totalPages: 3 } })));
      expect(window.location.pathname + window.location.hash).toBe(next);
    });

    it('has no page title: the tab is the title, and the record has one already', async () => {
      window.history.replaceState(null, '', '/organizations/o1#activity');
      const first = render(<AuditLogViewer orgId="o1" />);
      expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
      await tableScreen.findByText('Person p1');
      expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
      expect(screen.getByRole('button', { name: /Export/ })).toBeInTheDocument();
      first.unmount();
      window.history.replaceState(null, '', '/audit');
      render(<AuditLogViewer />);
      await tableScreen.findByText('Person p1');
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    });
  });
});
