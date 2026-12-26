import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { AUDIT_EXPORT_MAX_ROWS } from '@breeze/shared';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  timestamp: '2026-10-01T12:00:00.000Z',
  user: { name: `Person ${id}`, email: `${id}@example.com`, role: 'user' },
  action: 'user.login',
  resource: `Item ${id}`,
  resourceType: 'user',
  details: '{}',
  ipAddress: '',
  userAgent: '',
  sessionId: '',
  changes: { before: {}, after: {} },
  ...extra,
});

/** The real filter panel is mounted here, so this covers what the panel sends. */
function serve(entries: unknown[], pagination: { total: number; totalPages: number }) {
  fetchMock.mockImplementation(async (url) => ({
    ok: true,
    status: 200,
    json: async () => (String(url).startsWith('/audit-logs') ? { data: entries, pagination } : { data: [] }),
  }) as unknown as Response);
}

const listQueries = () => fetchMock.mock.calls
  .map(([url]) => String(url))
  .filter((url) => /^\/audit-logs(\/search)?\?/.test(url))
  .map((url) => new URLSearchParams(url.split('?')[1]));

const openPanel = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^Filters/ }));
  await screen.findByTestId('audit-date-preset-custom');
};
const apply = () => fireEvent.click(screen.getByRole('button', { name: 'Apply Filters' }));

describe('AuditLogViewer tells what the trail is', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/audit');
    fetchMock.mockReset();
    serve([entry('a')], { total: 1, totalPages: 1 });
  });

  it.each([
    ['success', 'Succeeded'],
    ['failure', 'Failed'],
    ['denied', 'Denied'],
    ['dispatched', 'Sent'],
  ])('shows in the row that an action ended as %s', async (result, words) => {
    serve([entry('a', { result })], { total: 1, totalPages: 1 });
    render(<AuditLogViewer />);
    const chip = await screen.findByTestId('audit-result');
    expect(chip).toHaveTextContent(words);
    expect(chip).toHaveAttribute('data-result', result);
    expect(screen.getByRole('columnheader', { name: 'Result' })).toBeInTheDocument();
  });

  it('does not call an action successful when the answer has no result', async () => {
    render(<AuditLogViewer />);
    const row = (await screen.findByText('Person a')).closest('tr')!;
    expect(within(row).queryByTestId('audit-result')).toBeNull();
    expect(within(row).getByText('Not reported')).toBeInTheDocument();
  });

  it('shows a date range as a filter, with a count and Clear', async () => {
    render(<AuditLogViewer />);
    await openPanel();
    fireEvent.click(screen.getByTestId('audit-date-preset-today'));
    apply();

    expect(await screen.findByTestId('audit-filter-count')).toHaveTextContent('1');
    expect(listQueries().at(-1)!.get('from')).toBeTruthy();

    fireEvent.click(screen.getByTestId('audit-clear-filters'));
    await waitFor(() => expect(listQueries().at(-1)!.has('from')).toBe(false));
    await screen.findByText('Person a');
    expect(screen.queryByTestId('audit-filter-count')).toBeNull();
  });

  it('says there is no date limit, and another filter adds no dates', async () => {
    render(<AuditLogViewer />);
    await openPanel();
    expect(screen.getByTestId('audit-date-preset-any')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('audit-date-preset-7d')).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(within(screen.getByTestId('audit-action-option-script')).getByRole('checkbox'));
    apply();
    await waitFor(() => expect(listQueries().at(-1)!.get('action')).toBe('script'));
    expect(listQueries().at(-1)!.has('from')).toBe(false);
    expect(listQueries().at(-1)!.has('to')).toBe(false);
  });

  it('offers no sorting of the page alone and keeps the order of the trail', async () => {
    serve([entry('z'), entry('a'), entry('m')], { total: 60, totalPages: 3 });
    render(<AuditLogViewer />);
    await screen.findByText('Person z');
    for (const header of screen.getAllByRole('columnheader')) {
      expect(within(header).queryByRole('button')).toBeNull();
    }
    expect(screen.getByRole('columnheader', { name: 'Timestamp' })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getAllByText(/^Person /).map((node) => node.textContent)).toEqual(['Person z', 'Person a', 'Person m']);
  });

  it('tells no match from an empty trail', async () => {
    serve([], { total: 0, totalPages: 0 });
    render(<AuditLogViewer />);
    expect(await screen.findByTestId('audit-empty')).toHaveTextContent('No audit logs found.');
    expect(screen.queryByTestId('audit-no-match')).toBeNull();

    await openPanel();
    fireEvent.click(screen.getByTestId('audit-date-preset-7d'));
    apply();
    expect(await screen.findByTestId('audit-no-match')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-empty')).toBeNull();

    fireEvent.click(screen.getByTestId('audit-no-match-clear-filters'));
    expect(await screen.findByTestId('audit-empty')).toBeInTheDocument();
  });

  it('skips the count for a filter by date only, and for no other filter', async () => {
    render(<AuditLogViewer />);
    await openPanel();
    fireEvent.click(screen.getByTestId('audit-date-preset-7d'));
    apply();
    await waitFor(() => expect(listQueries().at(-1)!.has('from')).toBe(true));
    expect(listQueries().at(-1)!.get('skipCount')).toBe('true');

    await openPanel();
    fireEvent.click(within(screen.getByTestId('audit-action-option-script')).getByRole('checkbox'));
    apply();
    await waitFor(() => expect(listQueries().at(-1)!.get('action')).toBe('script'));
    expect(listQueries().at(-1)!.has('skipCount')).toBe(false);
  });

  it('gives no line numbers under a page without a line when nothing was counted', async () => {
    serve([], { total: -1, totalPages: -1 });
    render(<AuditLogViewer />);
    await openPanel();
    fireEvent.click(screen.getByTestId('audit-date-preset-today'));
    apply();
    expect(await screen.findByTestId('audit-no-match')).toBeInTheDocument();
    expect(screen.queryByText(/^Showing/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('goes back to the last page when the next one turns out to be empty', async () => {
    const full = Array.from({ length: 25 }, (_, i) => entry(`n${i}`));
    fetchMock.mockImplementation(async (url) => {
      const page = new URLSearchParams(String(url).split('?')[1]).get('page');
      return {
        ok: true,
        status: 200,
        json: async () => (page === '1'
          ? { data: full, pagination: { total: -1, totalPages: -1 } }
          : { data: [], pagination: { total: 25, totalPages: 1 } }),
      } as unknown as Response;
    });
    render(<AuditLogViewer />);
    await screen.findByText('Person n0');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(listQueries().map((query) => query.get('page'))).toEqual(['1', '2', '1']));
    expect(await screen.findByText('Person n0')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-empty')).toBeNull();
  });

  describe('when a read fails', () => {
    const TIMEOUT = { error: 'The request took too long to complete', code: 'DB_STATEMENT_TIMEOUT' };
    /** Reads that `fails` picks get `status`; every other one gets a line. */
    const failWhen = (fails: (query: URLSearchParams) => boolean, status: number, body: unknown) => {
      fetchMock.mockImplementation(async (url) => {
        const [path, query] = String(url).split('?');
        const failed = path!.startsWith('/audit-logs') && fails(new URLSearchParams(query));
        return {
          ok: !failed,
          status: failed ? status : 200,
          json: async () => (failed ? body : { data: [entry('a')], pagination: { total: 1, totalPages: 1 } }),
        } as unknown as Response;
      });
    };
    const search = async (text: string, preset?: string) => {
      await openPanel();
      if (preset) fireEvent.click(screen.getByTestId(`audit-date-preset-${preset}`));
      fireEvent.change(screen.getByPlaceholderText('Search activity details'), { target: { value: text } });
      apply();
    };

    it('a search over the whole trail that ran out of time offers the last 7 days', async () => {
      failWhen((query) => query.has('q') && !query.has('from'), 503, TIMEOUT);
      render(<AuditLogViewer />);
      await search('printer');

      const error = await screen.findByTestId('audit-error');
      expect(error).toHaveTextContent('A date range makes the search faster.');
      expect(screen.queryByTestId('audit-empty')).toBeNull();

      fireEvent.click(screen.getByTestId('audit-error-last-7-days'));
      expect(await screen.findByText('Person a')).toBeInTheDocument();
      const query = listQueries().at(-1)!;
      expect(query.get('q')).toBe('printer');
      const from = new Date();
      from.setDate(from.getDate() - 7);
      expect(Math.abs(Date.parse(query.get('from')!) - from.getTime())).toBeLessThan(60_000);
      expect(screen.getByTestId('audit-filter-count')).toHaveTextContent('2');
    });

    it('keeps Filters with its count, and Clear, beside the error', async () => {
      failWhen((query) => query.has('q'), 503, TIMEOUT);
      render(<AuditLogViewer />);
      await search('printer');
      await screen.findByTestId('audit-error');
      expect(screen.getByTestId('audit-filter-count')).toHaveTextContent('1');

      await openPanel();
      expect(screen.getByPlaceholderText('Search activity details')).toHaveValue('printer');

      fireEvent.click(screen.getByTestId('audit-clear-filters'));
      expect(await screen.findByText('Person a')).toBeInTheDocument();
      expect(screen.queryByTestId('audit-error')).toBeNull();
      expect(listQueries().at(-1)!.has('q')).toBe(false);
    });

    it.each(['today', '7d'])('offers no 7 days when the range is already %s', async (preset) => {
      failWhen((query) => query.has('q'), 503, TIMEOUT);
      render(<AuditLogViewer />);
      await search('printer', preset);
      expect(await screen.findByTestId('audit-error')).toHaveTextContent('Choose a shorter date range');
      expect(screen.queryByTestId('audit-error-last-7-days')).toBeNull();
    });

    it('asks for a shorter range, not for a first one, when 30 days took too long', async () => {
      failWhen((query) => query.has('q'), 503, TIMEOUT);
      render(<AuditLogViewer />);
      await search('printer', '30d');
      expect(await screen.findByTestId('audit-error')).toHaveTextContent('Choose a shorter date range');
      expect(screen.getByTestId('audit-error-last-7-days')).toBeInTheDocument();
    });

    it('speaks of dates only for a timeout, and keeps Filters for every failure', async () => {
      failWhen(() => true, 500, { error: 'boom' });
      render(<AuditLogViewer />);
      const error = await screen.findByTestId('audit-error');
      expect(error).toHaveTextContent('Failed to fetch audit logs');
      expect(error).not.toHaveTextContent('date range');
      expect(screen.queryByTestId('audit-error-last-7-days')).toBeNull();
      expect(screen.getByRole('button', { name: /^Filters/ })).toBeInTheDocument();

      const reads = listQueries().length;
      fireEvent.click(screen.getByTestId('audit-error-retry'));
      await waitFor(() => expect(listQueries().length).toBe(reads + 1));
    });
  });

  describe('before the export', () => {
    it('says how many of how many lines the file will hold', async () => {
      serve([entry('a')], { total: AUDIT_EXPORT_MAX_ROWS + 2_345, totalPages: 494 });
      render(<AuditLogViewer />);
      const note = await screen.findByTestId('audit-export-note');
      expect(note).toHaveTextContent('12,345 lines match');
      expect(note).toHaveTextContent('newest 10,000');
    });

    it('names the limit while the total is not counted and more pages may follow', async () => {
      serve(Array.from({ length: 25 }, (_, i) => entry(`n${i}`)), { total: -1, totalPages: -1 });
      render(<AuditLogViewer />);
      expect(await screen.findByTestId('audit-export-note')).toHaveTextContent('at most the newest 10,000 lines');
    });

    it.each([
      ['the total fits', { total: AUDIT_EXPORT_MAX_ROWS, totalPages: 400 }],
      ['the whole trail is on the page', { total: -1, totalPages: -1 }],
    ])('says nothing when %s', async (_name, pagination) => {
      serve([entry('a')], pagination);
      render(<AuditLogViewer />);
      await screen.findByText('Person a');
      expect(screen.queryByTestId('audit-export-note')).toBeNull();
    });
  });
});
