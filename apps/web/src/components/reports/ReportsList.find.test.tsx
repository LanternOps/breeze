import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const org = vi.hoisted(() => ({ currentOrgId: 'org-1' as string | null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { canManagePartnerWide: false, permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => org }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));
vi.mock('./reportExport', () => ({ exportReport: vi.fn(), downloadBlob: vi.fn(), getBrowserTimezone: () => 'UTC' }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ReportsList from './ReportsList';

const report = (id: string, name: string, over = {}) => ({
  id, name, type: 'device_inventory', schedule: 'weekly', format: 'pdf', config: {}, orgId: 'org-1', orgName: 'Acme', partnerId: null,
  portalSelfService: false, lastGeneratedAt: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
});
const ROWS = [
  report('b', 'Backups', { type: 'backup_status', schedule: 'monthly', lastGeneratedAt: '2026-05-01T00:00:00Z' }),
  report('a', 'Alerts', { type: 'alert_summary', lastGeneratedAt: '2026-06-01T00:00:00Z' }),
  report('c', 'Computers'),
];
const ok = (payload: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(payload) });
/** The list as the server filters it. */
const listAnswer = (url: string, rows = ROWS) => {
  const query = new URL(url, 'http://x').searchParams;
  const data = rows.filter((r) => (!query.get('type') || r.type === query.get('type')) && (!query.get('schedule') || r.schedule === query.get('schedule')));
  return ok({ data, pagination: { page: 1, limit: 50, total: data.length } });
};
const isList = (url: string) => /^\/reports(\?|$)/.test(url);
const names = () => screen.queryAllByTestId(/^report-row-/).map((row) => row.getAttribute('data-testid')!.replace('report-row-', ''));

beforeEach(() => {
  vi.clearAllMocks();
  org.currentOrgId = 'org-1';
  window.history.replaceState(null, '', '/reports');
  fetchWithAuth.mockImplementation(async (url: string) => (isList(url) ? listAnswer(url) : ok({ data: [] })));
});

describe('finding a report in the list', () => {
  it('searches by name, says when nothing matches, and clears', async () => {
    render(<ReportsList />);
    await screen.findByTestId('report-row-a');
    const user = userEvent.setup();
    await user.type(screen.getByTestId('reports-search'), 'comp{Enter}');
    expect(names()).toEqual(['c']);
    expect(window.location.hash).toBe('#q=comp');
    await user.type(screen.getByTestId('reports-search'), 'xyz{Enter}');
    expect(names()).toEqual([]);
    await user.click(screen.getByTestId('reports-no-match-clear-filters'));
    expect(names()).toEqual(['b', 'a', 'c']);
    expect(window.location.hash).toBe('');
  });

  it('filters by type and schedule over all reports: the server is asked', async () => {
    render(<ReportsList />);
    await screen.findByTestId('report-row-a');
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Type'), 'Alert Summary');
    await waitFor(() => expect(names()).toEqual(['a']));
    expect(fetchWithAuth.mock.calls.some(([url]) => isList(url) && url.includes('type=alert_summary'))).toBe(true);
    await user.selectOptions(screen.getByLabelText('Schedule'), 'Monthly');
    // Nothing matches is not "No reports yet".
    expect(await screen.findByTestId('reports-no-match')).toBeInTheDocument();
    expect(screen.queryByText('No reports yet')).toBeNull();
  });

  it('sorts by a column in both directions', async () => {
    render(<ReportsList />);
    await screen.findByTestId('report-row-a');
    fireEvent.click(screen.getByTestId('reports-sort-name'));
    expect(names()).toEqual(['a', 'b', 'c']);
    fireEvent.click(screen.getByTestId('reports-sort-name'));
    expect(names()).toEqual(['c', 'b', 'a']);
    // The newest first; a report that never ran comes last either way.
    fireEvent.click(screen.getByTestId('reports-sort-lastGenerated'));
    expect(names()).toEqual(['a', 'b', 'c']);
    fireEvent.click(screen.getByTestId('reports-sort-lastGenerated'));
    expect(names()).toEqual(['b', 'a', 'c']);
  });

  it('opens with what the address says', async () => {
    window.history.replaceState(null, '', '/reports#q=alert&schedule=weekly&sort=name&dir=desc');
    render(<ReportsList />);
    await waitFor(() => expect(names()).toEqual(['a']));
    expect(screen.getByTestId('reports-search')).toHaveValue('alert');
    expect(screen.getByLabelText('Schedule')).toHaveValue('weekly');
  });

  it('claims no more than the loaded rows', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => (isList(url) ? ok({ data: ROWS, pagination: { page: 1, limit: 50, total: 80 } }) : ok({ data: [] })));
    render(<ReportsList />);
    expect(await screen.findByTestId('reports-list-cut')).not.toHaveTextContent('look only');
    fireEvent.click(screen.getByTestId('reports-sort-name'));
    expect(screen.getByTestId('reports-list-cut')).toHaveTextContent('look only at the reports shown');
  });
});

describe('a filter whose rows cannot be read', () => {
  it('leaves no rows of the former filter, no Load more, and the error stays until a retry works', async () => {
    let down = false;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (!isList(url)) return ok({ data: [] });
      if (down) return { ok: false, status: 500, json: () => Promise.resolve({}) };
      const monthly = url.includes('schedule=monthly');
      return ok({ data: monthly ? [ROWS[0]] : ROWS, pagination: { page: 1, limit: 50, total: monthly ? 1 : 80 } });
    });
    render(<ReportsList />);
    await screen.findByTestId('reports-list-cut');
    const user = userEvent.setup();
    down = true;
    await user.selectOptions(screen.getByLabelText('Schedule'), 'Monthly');
    expect(await screen.findByTestId('reports-error')).toBeInTheDocument();
    expect(names()).toEqual([]);
    expect(screen.queryByTestId('reports-list-cut')).toBeNull();
    // Not "nothing matches": nobody knows. The filter stays within reach.
    expect(screen.queryByTestId('reports-no-match')).toBeNull();
    expect(screen.getByLabelText('Schedule')).toHaveValue('monthly');
    down = false;
    await user.click(within(screen.getByTestId('reports-error')).getByRole('button'));
    await waitFor(() => expect(names()).toEqual(['b']));
    expect(screen.queryByTestId('reports-error')).toBeNull();
  });
});

describe('the heads of the table', () => {
  it('have one style, and a head on two lines keeps its text on the left', async () => {
    render(<ReportsList />);
    await screen.findByTestId('report-row-a');
    const heads = within(screen.getAllByRole('table')[0]!).getAllByRole('columnheader');
    expect(heads).toHaveLength(7);
    // A browser does not hand capitals and tracking on to a sort button.
    expect(heads[0]!.closest('tr')!.className).not.toMatch(/uppercase|tracking|font-semibold/);
    for (const head of heads) expect(head).toHaveClass('font-medium');
    for (const button of heads.flatMap((head) => within(head).queryAllByRole('button'))) expect(button.parentElement).toHaveClass('[&>button]:text-left');
  });

  it('the fixed head is opaque and has the colour of its row', async () => {
    render(<ReportsList />);
    await screen.findByTestId('report-row-a');
    const fixed = screen.getByRole('columnheader', { name: 'Actions' });
    expect(fixed.closest('thead')).toHaveClass('bg-muted/40');
    expect(fixed).toHaveClass('sticky', 'bg-card', 'from-muted/40', 'to-muted/40');
    expect(fixed).not.toHaveClass('bg-muted');
  });
});

describe('the tabs', () => {
  it('are in the address, and Back leads to the one before', async () => {
    render(<ReportsList />);
    await screen.findByTestId('report-row-a');
    fireEvent.click(screen.getByTestId('reports-tab-runs'));
    expect(window.location.hash).toBe('#runs');
    expect(await screen.findByText('No recent runs')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('reports-tab-saved'));
    expect(window.location.hash).toBe('');
    expect(await screen.findByTestId('report-row-a')).toBeInTheDocument();
    act(() => window.history.back());
    await waitFor(() => expect(window.location.hash).toBe('#runs'));
    expect(await screen.findByText('No recent runs')).toBeInTheDocument();
  });
});

describe('after an action', () => {
  it('the list stays on screen while it is read again', async () => {
    render(<ReportsList />);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('report-actions-a'));
    fetchWithAuth.mockImplementation((url: string) => (isList(url) ? new Promise(() => {}) : Promise.resolve(ok({}))));
    await user.click(screen.getByTestId('report-delete-a'));
    await user.click(await screen.findByTestId('report-delete-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/reports/a', { method: 'DELETE' }));
    // Gone at once; the others did not move.
    await waitFor(() => expect(names()).toEqual(['b', 'c']));
  });

  it('an action that ends after a filter was chosen reads the list with that filter', async () => {
    let end: (value: unknown) => void = () => {};
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.endsWith('/generate')) return new Promise((resolve) => { end = resolve; });
      return Promise.resolve(isList(url) ? listAnswer(url) : ok({ data: [] }));
    });
    render(<ReportsList />);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('report-actions-a'));
    await user.click(screen.getByTestId('report-generate-a'));
    await user.selectOptions(screen.getByLabelText('Type'), 'Alert Summary');
    await waitFor(() => expect(names()).toEqual(['a']));
    fetchWithAuth.mockClear();
    await act(async () => end(ok({})));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([url]) => isList(url))).toBe(true));
    expect(fetchWithAuth.mock.calls.filter(([url]) => isList(url)).every(([url]) => url.includes('type=alert_summary'))).toBe(true);
  });

  it('a change of organization leaves nothing of the one before', async () => {
    const { rerender } = render(<ReportsList />);
    await screen.findByTestId('report-row-a');
    let late: (value: unknown) => void = () => {};
    fetchWithAuth.mockImplementation((url: string) => (isList(url) ? new Promise((resolve) => { late = resolve; }) : Promise.resolve(ok({ data: [] }))));
    org.currentOrgId = 'org-2';
    rerender(<ReportsList />);
    await waitFor(() => expect(names()).toEqual([]));
    await act(async () => late(ok({ data: [report('z', 'Zebra')] })));
    expect(names()).toEqual(['z']);
  });
});

describe('a report the customer sees in the portal', () => {
  it('says why it cannot be edited or deleted, and still opens', async () => {
    fetchWithAuth.mockImplementation(async (url: string) =>
      isList(url) ? ok({ data: [report('p', 'Portal', { portalSelfService: true, lastGeneratedAt: '2026-06-01T00:00:00Z' })] }) : ok({ data: [] }));
    render(<ReportsList />);
    const row = await screen.findByTestId('report-row-p');
    expect(within(row).getByTestId('report-locked-p')).toHaveTextContent('Customers see it in the customer portal');
    await userEvent.setup().click(within(row).getByTestId('report-actions-p'));
    expect(screen.getByTestId('report-open-latest-p')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('report-edit-p')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('report-delete-p')).toHaveTextContent('customer portal');
  });
});
