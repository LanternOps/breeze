import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeliverableTable from './DeliverableTable';
import type { Deliverable } from '../../lib/api/serviceDeliverables';
import { useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const signIn = (...actions: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'contracts', action })) } as never,
});

const jsonResp = (status: number, payload: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const base: Deliverable = {
  id: 'd-1',
  orgId: 'org-1',
  contractId: 'ct-1',
  name: 'Monthly executive report',
  description: null,
  cadence: 'monthly',
  anchorDueDate: '2026-01-05',
  effectiveFrom: '2026-01-01',
  effectiveUntil: null,
  leadDays: 7,
  graceDays: 14,
  artifactRequired: true,
  completionMode: 'explicit',
  autoEvidenceReportId: null,
  ownerUserId: null,
  ticketCategoryId: null,
  instructions: null,
  checklistTemplateId: null,
  portalVisible: true,
  active: true,
  sortOrder: 0,
  createdBy: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  contractName: 'Acme MSA',
  nextDue: '2026-10-05',
  lastDelivered: { at: '2026-09-07', late: true, note: null },
  openCount: 1,
  status: 'on_track',
};

const standalone: Deliverable = {
  ...base,
  id: 'd-2',
  contractId: null,
  contractName: null,
  name: 'Quarterly business review',
  cadence: 'quarterly',
  lastDelivered: null,
  status: 'late',
};

function makeFetcher(rows: Deliverable[]) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path.startsWith('/orgs/org-1/deliverables')) return jsonResp(200, { data: rows });
    if (method === 'GET' && path.startsWith('/contracts')) {
      return jsonResp(200, { data: [{ id: 'ct-1', name: 'Acme MSA', status: 'active' }, { id: 'ct-2', name: 'Acme Onboarding', status: 'draft' }, { id: 'ct-x', name: 'Old', status: 'cancelled' }] });
    }
    if (method === 'DELETE') return jsonResp(204, {});
    if (method === 'PATCH') {
      // The API answers PATCH/POST with the full summary shape (`Deliverable`),
      // so `replaceRow(saved)` keeps contractName/status/nextDue intact.
      const body = JSON.parse(String(init?.body)) as Partial<Deliverable>;
      const saved: Deliverable = { ...rows[0], ...body, updatedAt: '2026-02-01T00:00:00Z' };
      return jsonResp(200, { data: saved });
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
}

/** In the table: the same row stands in the cards of a phone. */
const inRow = async (id: string, testId: string) => within(await screen.findByTestId(`deliverables-table-row-${id}`)).getByTestId(testId);
const rowIds = () => screen.getAllByTestId(/^deliverables-table-row-/).map((r) => r.getAttribute('data-testid')!.replace('deliverables-table-row-', ''));
const listReads = (fetcher: { mock: { calls: unknown[][] } }) => fetcher.mock.calls
  .filter(([p, i]) => ((i as RequestInit | undefined)?.method ?? 'GET') === 'GET' && String(p).startsWith('/orgs/org-1/deliverables')).length;

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  window.localStorage.clear();
  signIn('read', 'write');
});

/** What this person chose under "Columns" stands in the browser; here every column. */
const showEveryColumn = (listId: string) => window.localStorage.setItem(`breeze.list.u1.${listId}`, JSON.stringify({
  v: 1, pageSize: 50, columns: ['name', 'contract', 'cadence', 'nextDue', 'lastDelivered', 'status', 'portal'].map((id) => ({ id, visible: true })),
}));
const shownColumns = () => within(screen.getByTestId('deliverables-table')).getAllByRole('columnheader').map((th) => th.textContent?.trim()).filter(Boolean);

describe('DeliverableTable', () => {
  it('starts with the columns that fit, and keeps the two others under "Columns"', async () => {
    render(<DeliverableTable fetcher={makeFetcher([base])} orgId="org-1" groupByContract />);
    await screen.findByTestId('deliverables-table-row-d-1');
    expect(shownColumns()).toEqual(['Deliverable', 'Contract', 'Cadence', 'Next due', 'Status', 'Row actions']);
  });

  it('leaves the columns that a person chose before', async () => {
    showEveryColumn('org.deliverables');
    render(<DeliverableTable fetcher={makeFetcher([base])} orgId="org-1" groupByContract />);
    await screen.findByTestId('deliverables-table-row-d-1');
    expect(shownColumns()).toEqual(expect.arrayContaining(['Last delivered', 'Portal']));
  });

  it('renders one row per deliverable with cadence, dates, late pill and status pill', async () => {
    showEveryColumn('contract.deliverables');
    const fetcher = makeFetcher([base, standalone]);
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" contractId="ct-1" />);

    await waitFor(() => expect(screen.getByTestId('deliverables-table')).toBeInTheDocument());
    expect(fetcher).toHaveBeenCalledWith('/orgs/org-1/deliverables?contractId=ct-1');

    const row1 = screen.getByTestId('deliverables-table-row-d-1');
    expect(within(row1).getByText('Monthly executive report')).toBeInTheDocument();
    expect(within(row1).getByText('Monthly')).toBeInTheDocument();
    expect(within(row1).getByText('On track')).toBeInTheDocument();
    // lastDelivered.late renders a "Late" pill next to the delivered date
    expect(within(row1).getByText('Late')).toBeInTheDocument();

    const row2 = screen.getByTestId('deliverables-table-row-d-2');
    expect(within(row2).getByText('Quarterly')).toBeInTheDocument();
    expect(within(row2).getByText('Late')).toBeInTheDocument();
  });

  it('calls onSelect with the deliverable when its name is clicked', async () => {
    const onSelect = vi.fn();
    render(<DeliverableTable fetcher={makeFetcher([base])} orgId="org-1" onSelect={onSelect} />);
    fireEvent.click(await inRow('d-1', 'deliverable-name-d-1'));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'd-1' }));
  });

  it('deactivates through a question that names it, DELETEs via runAction and toasts', async () => {
    const fetcher = makeFetcher([base]);
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" />);
    fireEvent.click(await inRow('d-1', 'deliverables-menu-d-1'));
    fireEvent.click(await screen.findByTestId('deliverables-action-deactivate-d-1'));

    // It asks first, and nothing is sent yet.
    expect(await screen.findByRole('dialog')).toHaveTextContent('Deactivate Monthly executive report? Open occurrences will be closed and no new ones will be scheduled.');
    expect(fetcher).not.toHaveBeenCalledWith('/orgs/org-1/deliverables/d-1', expect.objectContaining({ method: 'DELETE' }));

    fireEvent.click(screen.getByTestId('deliverable-deactivate-confirm'));
    await waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith('/orgs/org-1/deliverables/d-1', expect.objectContaining({ method: 'DELETE' })),
    );
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Deliverable deactivated' })),
    );
    // list reloads after the deactivate
    await waitFor(() => expect(fetcher.mock.calls.filter(([p, i]) => (i?.method ?? 'GET') === 'GET' && String(p).startsWith('/orgs/org-1/deliverables')).length).toBe(2));
  });

  it('toggles portal visibility with a PATCH through runAction and keeps the row summary intact', async () => {
    showEveryColumn('org.deliverables');
    const fetcher = makeFetcher([base, standalone]);
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" groupByContract />);
    const toggle = await inRow('d-1', 'deliverable-portal-toggle-d-1');
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(
        '/orgs/org-1/deliverables/d-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ portalVisible: false }) }),
      ),
    );
    await waitFor(async () => expect(await inRow('d-1', 'deliverable-portal-toggle-d-1')).not.toBeChecked());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));

    // The row was replaced with the PATCH response, which must be the full
    // summary: status pill, contract group and dates all survive the toggle.
    const row1 = screen.getByTestId('deliverables-table-row-d-1');
    expect(within(row1).getByTestId('deliverable-status-d-1').textContent).toBe('On track');
    expect(within(row1).getByText('Late')).toBeInTheDocument();
    expect(within(row1).getByText('Acme MSA')).toBeInTheDocument();
    expect(rowIds()).toEqual(['d-1', 'd-2']);
    // No reload was needed: still exactly one GET.
    expect(fetcher.mock.calls.filter(([p, i]) => (i?.method ?? 'GET') === 'GET' && String(p).startsWith('/orgs/org-1/deliverables')).length).toBe(1);
  });

  it('names the contract of each row and starts in the order of the contracts, the rows without one last', async () => {
    const early: Deliverable = { ...base, id: 'd-3', name: 'Zeta', contractId: 'ct-0', contractName: 'Aardvark' };
    render(<DeliverableTable fetcher={makeFetcher([standalone, base, early])} orgId="org-1" groupByContract />);
    const row = await screen.findByTestId('deliverables-table-row-d-1');
    expect(within(row).getByRole('link', { name: 'Acme MSA' })).toHaveAttribute('href', '/contracts/ct-1');
    expect(within(screen.getByTestId('deliverables-table-row-d-2')).getByText('No contract')).toBeInTheDocument();
    expect(rowIds()).toEqual(['d-3', 'd-1', 'd-2']);
  });

  it('on a contract it names no contract and keeps the order of the server', async () => {
    render(<DeliverableTable fetcher={makeFetcher([standalone, base])} orgId="org-1" contractId="ct-1" />);
    const row = await screen.findByTestId('deliverables-table-row-d-1');
    expect(within(row).queryByText('Acme MSA')).toBeNull();
    expect(rowIds()).toEqual(['d-2', 'd-1']);
  });

  it('can be searched by name and contract, filtered by status and sorted, in the address beside the tab', async () => {
    window.location.hash = '#service';
    const review: Deliverable = { ...base, id: 'd-3', name: 'Annual review', cadence: 'annual', status: 'due_soon', nextDue: '2026-09-01' };
    render(<DeliverableTable fetcher={makeFetcher([base, standalone, review])} orgId="org-1" groupByContract />);
    await screen.findByTestId('deliverables-table-row-d-1');
    fireEvent.click(screen.getByTestId('deliverables-table-sort-nextDue'));
    await waitFor(() => expect(rowIds()[0]).toBe('d-3'));
    fireEvent.change(screen.getByTestId('deliverables-filter-search'), { target: { value: 'acme' } });
    await waitFor(() => expect(rowIds()).toEqual(['d-3', 'd-1']));
    expect(window.location.hash).toMatch(/^#service&/);
    expect(window.location.hash).toContain('deliverables.q=acme');
  });

  it('shows 50 of 120 at a time and says how many there are', async () => {
    const many = Array.from({ length: 120 }, (_, i): Deliverable => ({ ...base, id: `d-${i}`, name: `Deliverable ${i}` }));
    render(<DeliverableTable fetcher={makeFetcher(many)} orgId="org-1" />);
    await screen.findByTestId('deliverables-table-row-d-0');
    expect(rowIds()).toHaveLength(50);
    expect(screen.getByTestId('deliverables-pager-range')).toHaveTextContent('120');
  });

  it('a list read again keeps its page, its search and its rows until the answer', async () => {
    const many = Array.from({ length: 120 }, (_, i): Deliverable => ({ ...base, id: `d-${i}`, name: `Deliverable ${i}` }));
    const fetcher = makeFetcher(many);
    const { rerender } = render(<DeliverableTable fetcher={fetcher} orgId="org-1" />);
    await screen.findByTestId('deliverables-table-row-d-0');
    fireEvent.change(screen.getByTestId('deliverables-filter-search'), { target: { value: 'deliverable' } });
    await waitFor(() => expect(window.location.hash).toContain('q=deliverable'));
    fireEvent.click(screen.getByTestId('deliverables-pager-next'));
    await screen.findByTestId('deliverables-table-row-d-50');
    rerender(<DeliverableTable fetcher={fetcher} orgId="org-1" refreshKey={1} />);
    expect(screen.getByTestId('deliverables-table-row-d-50')).toBeInTheDocument();
    await waitFor(() => expect(listReads(fetcher)).toBe(2));
    expect(screen.getByTestId('deliverables-table-row-d-50')).toBeInTheDocument();
    expect(screen.getByTestId('deliverables-filter-search')).toHaveValue('deliverable');
    fetcher.mockImplementation(async () => jsonResp(500, { error: 'down' }));
    rerender(<DeliverableTable fetcher={fetcher} orgId="org-1" refreshKey={2} />);
    expect(await screen.findByTestId('deliverables-stale')).toBeInTheDocument();
    expect(screen.getByTestId('deliverables-table-row-d-50')).toBeInTheDocument();
  });

  it('a first read that failed can be tried again', async () => {
    const fetcher = makeFetcher([base]);
    fetcher.mockImplementationOnce(async () => jsonResp(500, { error: 'down' }));
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('deliverables-state-retry'));
    expect(await screen.findByTestId('deliverables-table-row-d-1')).toBeInTheDocument();
  });

  it('a late answer for the contract before is never shown', async () => {
    let late!: (response: Response) => void;
    const fetcher = vi.fn((path: string) => (path.includes('ct-1')
      ? new Promise<Response>((resolve) => { late = resolve; })
      : Promise.resolve(jsonResp(200, { data: [standalone] }))));
    const { rerender } = render(<DeliverableTable fetcher={fetcher} orgId="org-1" contractId="ct-1" />);
    await waitFor(() => expect(late).toBeDefined());
    rerender(<DeliverableTable fetcher={fetcher} orgId="org-1" contractId="ct-2" />);
    await screen.findByTestId('deliverables-table-row-d-2');
    await act(async () => { late(jsonResp(200, { data: [base] })); await new Promise((r) => setTimeout(r, 0)); });
    expect(rowIds()).toEqual(['d-2']);
  });

  it('on a contract the search does not look at the name of that contract', async () => {
    render(<DeliverableTable fetcher={makeFetcher([base, { ...base, id: 'd-3', name: 'Acme review' }])} orgId="org-1" contractId="ct-1" />);
    await screen.findByTestId('deliverables-table-row-d-1');
    fireEvent.change(screen.getByTestId('deliverables-filter-search'), { target: { value: 'acme' } });
    await waitFor(() => expect(rowIds()).toEqual(['d-3']));
  });

  it('a save answered late does not close the deliverable opened meanwhile', async () => {
    const plain = makeFetcher([base, standalone]);
    let saved!: (r: Response) => void;
    const fetcher = vi.fn((path: string, init?: RequestInit) => (init?.method === 'PATCH'
      ? new Promise<Response>((resolve) => { saved = resolve; }) : plain(path, init)));
    render(<DeliverableTable fetcher={fetcher} orgId="org-1" />);
    fireEvent.click(await inRow('d-1', 'deliverables-inline-edit-d-1'));
    fireEvent.click(await screen.findByTestId('deliverable-form-save'));
    await waitFor(() => expect(saved).toBeDefined());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await inRow('d-2', 'deliverables-inline-edit-d-2'));
    fireEvent.change(await screen.findByDisplayValue('Quarterly business review'), { target: { value: 'Typed' } });
    await act(async () => { saved(jsonResp(200, { data: base })); await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByDisplayValue('Typed')).toBeInTheDocument();
  });

  it('offers Deactivate for an active deliverable only', async () => {
    render(<DeliverableTable fetcher={makeFetcher([{ ...base, active: false, status: 'inactive' }])} orgId="org-1" />);
    expect(await inRow('d-1', 'deliverables-inline-edit-d-1')).toBeInTheDocument();
    expect(screen.queryByTestId('deliverables-menu-d-1')).toBeNull();
  });

  it('renders the empty state when there are no deliverables', async () => {
    render(<DeliverableTable fetcher={makeFetcher([])} orgId="org-1" />);
    expect(await screen.findByText(/No deliverables yet/)).toBeInTheDocument();
  });

  describe('bulk reschedule (#9314)', () => {
    const d3: Deliverable = { ...base, id: 'd-3', name: 'Third', contractId: null, contractName: null };
    const occ = (id: string, status: string, dueAt: string) => ({ id, status, dueAt });

    function bulkFetcher(opts: { bulk?: () => Response } = {}) {
      return vi.fn(async (path: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'POST' && path === '/orgs/org-1/deliverables/occurrences/reschedule') {
          return opts.bulk ? opts.bulk() : jsonResp(200, { data: { results: [] } });
        }
        const m = /^\/orgs\/org-1\/deliverables\/(d-\d)\/occurrences/.exec(path);
        if (method === 'GET' && m) {
          const id = m[1];
          // newest first, like the API; the oldest LIVE one (not the delivered one) must be picked
          return jsonResp(200, { data: [occ(`${id}-new`, 'scheduled', '2026-12-01'), occ(`${id}-old`, 'open', '2026-10-01'), occ(`${id}-done`, 'delivered', '2026-08-01')] });
        }
        if (method === 'GET' && path.startsWith('/orgs/org-1/deliverables')) return jsonResp(200, { data: [base, standalone, d3] });
        throw new Error(`unexpected ${method} ${path}`);
      });
    }

    async function selectThreeAndSubmit(fetcher: ReturnType<typeof bulkFetcher>) {
      render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
      for (const id of ['d-1', 'd-2', 'd-3']) fireEvent.click(await screen.findByTestId(`deliverables-table-select-${id}`));
      fireEvent.click(screen.getByTestId('deliverables-bulk-action-reschedule'));
      fireEvent.change(screen.getByTestId('deliverables-bulk-date'), { target: { value: '2026-11-30' } });
      fireEvent.click(screen.getByTestId('deliverables-bulk-confirm'));
    }
    const bulkCalls = (fetcher: ReturnType<typeof bulkFetcher>) =>
      fetcher.mock.calls.filter(([p, i]) => i?.method === 'POST' && p === '/orgs/org-1/deliverables/occurrences/reschedule');

    it('selecting three rows calls the bulk endpoint once with each oldest live occurrence', async () => {
      const results = ['d-1-old', 'd-2-old', 'd-3-old'].map((occurrenceId) => ({ occurrenceId, ok: true }));
      const fetcher = bulkFetcher({ bulk: () => jsonResp(200, { data: { results } }) });
      await selectThreeAndSubmit(fetcher);
      await waitFor(() => expect(bulkCalls(fetcher)).toHaveLength(1));
      expect(JSON.parse(String(bulkCalls(fetcher)[0][1]?.body))).toEqual({
        occurrenceIds: ['d-1-old', 'd-2-old', 'd-3-old'], dueAt: '2026-11-30',
      });
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '3 occurrences rescheduled' })));
    });

    it('reports rows the API refused instead of claiming full success', async () => {
      const results = [
        { occurrenceId: 'd-1-old', ok: true },
        { occurrenceId: 'd-2-old', ok: false, status: 409, code: 'INVALID_OCCURRENCE_TRANSITION', error: 'x' },
        { occurrenceId: 'd-3-old', ok: true },
      ];
      const fetcher = bulkFetcher({ bulk: () => jsonResp(200, { data: { results } }) });
      await selectThreeAndSubmit(fetcher);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: '2 rescheduled, 1 could not be moved' })));
      // The refused one stays ticked, for another date.
      await waitFor(() => expect(screen.getByTestId('deliverables-bulk-count')).toHaveTextContent('1 selected'));
      expect(await screen.findByTestId('deliverables-table-select-d-2')).toBeChecked();
      expect(screen.getByTestId('deliverables-table-select-d-1')).not.toBeChecked();
    });

    it('a failed request is toasted through runAction', async () => {
      const fetcher = bulkFetcher({ bulk: () => jsonResp(500, { error: 'boom' }) });
      await selectThreeAndSubmit(fetcher);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(bulkCalls(fetcher)).toHaveLength(1);
    });

    it('warns and sends nothing when no selected deliverable has a live occurrence', async () => {
      const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && /\/d-1\/occurrences/.test(path)) return jsonResp(200, { data: [{ id: 'x', status: 'delivered', dueAt: '2026-08-01' }] });
        if (method === 'GET') return jsonResp(200, { data: [base] });
        throw new Error(`unexpected ${method} ${path}`);
      });
      render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
      fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
      fireEvent.click(screen.getByTestId('deliverables-bulk-action-reschedule'));
      fireEvent.change(screen.getByTestId('deliverables-bulk-date'), { target: { value: '2026-11-30' } });
      fireEvent.click(screen.getByTestId('deliverables-bulk-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
      expect(fetcher.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false);
    });

    it('counts a selected deliverable with nothing live as not moved', async () => {
      const results = [{ occurrenceId: 'd-1-old', ok: true }, { occurrenceId: 'd-2-old', ok: true }];
      const base2 = bulkFetcher({ bulk: () => jsonResp(200, { data: { results } }) });
      const fetcher = vi.fn(async (path: string, init?: RequestInit) =>
        /\/d-3\/occurrences/.test(path) ? jsonResp(200, { data: [occ('z', 'waived', '2026-08-01')] }) : base2(path, init));
      await selectThreeAndSubmit(fetcher as unknown as ReturnType<typeof bulkFetcher>);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: '2 rescheduled, 1 could not be moved' })));
      await waitFor(() => expect(screen.getByTestId('deliverables-bulk-count')).toHaveTextContent('1 selected'));
      expect(await screen.findByTestId('deliverables-table-select-d-3')).toBeChecked();
    });

    it('unticks by the deliverable an answer belongs to, in whatever order the answers come', async () => {
      const results = [
        { occurrenceId: 'd-3-old', ok: true },
        { occurrenceId: 'd-1-old', ok: false, status: 404, code: 'NOT_FOUND', error: 'x' },
        { occurrenceId: 'd-2-old', ok: false, status: 409, code: 'INVALID_OCCURRENCE_TRANSITION', error: 'x' },
      ];
      await selectThreeAndSubmit(bulkFetcher({ bulk: () => jsonResp(200, { data: { results } }) }));
      await waitFor(() => expect(screen.getByTestId('deliverables-bulk-count')).toHaveTextContent('2 selected'));
      expect(await screen.findByTestId('deliverables-table-select-d-3')).not.toBeChecked();
    });

    describe('the oldest open occurrence of each', () => {
      const reads = (fetcher: ReturnType<typeof vi.fn>) =>
        fetcher.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith('/orgs/org-1/deliverables/d-') && path.includes('/occurrences'));
      const movedIds = (fetcher: ReturnType<typeof vi.fn>) => JSON.parse(String(
        fetcher.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST')![1].body)).occurrenceIds;
      /** `answers`: what the list of one deliverable gives for a query. */
      const withLists = (answers: (id: string, query: URLSearchParams) => unknown) => {
        const rest = bulkFetcher({ bulk: () => jsonResp(200, { data: { results: [] } }) });
        return vi.fn(async (path: string, init?: RequestInit) => {
          const m = /\/(d-\d)\/occurrences\?(.*)$/.exec(path);
          return m ? jsonResp(200, answers(m[1]!, new URLSearchParams(m[2]))) : rest(path, init);
        });
      };

      it('is asked of the server, one row for each deliverable', async () => {
        const fetcher = withLists((id) => ({ data: [occ(`${id}-2019`, 'missed', '2019-01-01')], applied: { state: 'live', order: 'asc' } }));
        await selectThreeAndSubmit(fetcher as unknown as ReturnType<typeof bulkFetcher>);
        await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
        expect(movedIds(fetcher)).toEqual(['d-1-2019', 'd-2-2019', 'd-3-2019']);
        const asked = reads(fetcher);
        expect(asked).toHaveLength(3);
        for (const path of asked) {
          expect(Object.fromEntries(new URLSearchParams(path.split('?')[1]))).toEqual({ state: 'live', order: 'asc', limit: '1' });
        }
      });

      it('comes from the newest 100 on an older server, which ignores the filter and gives its newest row', async () => {
        const all = (id: string) => [occ(`${id}-new`, 'scheduled', '2026-12-01'), occ(`${id}-old`, 'open', '2026-10-01'), occ(`${id}-done`, 'delivered', '2026-08-01')];
        const fetcher = withLists((id, query) => ({ data: all(id).slice(0, Number(query.get('limit'))) }));
        await selectThreeAndSubmit(fetcher as unknown as ReturnType<typeof bulkFetcher>);
        await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
        expect(movedIds(fetcher)).toEqual(['d-1-old', 'd-2-old', 'd-3-old']);
        expect(reads(fetcher).filter((path) => path.endsWith('?limit=100'))).toHaveLength(3);
      });
    });

    it('asks for the date in a window that names the deliverables, and sends nothing without one', async () => {
      const fetcher = bulkFetcher();
      render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
      fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
      fireEvent.click(screen.getByTestId('deliverables-table-select-d-2'));
      const reads = fetcher.mock.calls.length;
      fireEvent.click(screen.getByTestId('deliverables-bulk-action-reschedule'));
      const dialog = screen.getByRole('dialog', { name: 'Reschedule deliverables' });
      expect(dialog).toHaveTextContent('each of these 2 deliverables');
      expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Monthly executive report', 'Quarterly business review']);
      expect(screen.getByTestId('deliverables-bulk-confirm')).toBeDisabled();
      expect(fetcher.mock.calls).toHaveLength(reads);
    });

    it('unticks the deliverables it moved and closes', async () => {
      const results = ['d-1-old', 'd-2-old', 'd-3-old'].map((occurrenceId) => ({ occurrenceId, ok: true }));
      await selectThreeAndSubmit(bulkFetcher({ bulk: () => jsonResp(200, { data: { results } }) }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(await screen.findByTestId('deliverables-table-select-d-1')).not.toBeChecked();
      expect(screen.queryByTestId('deliverables-bulk')).toBeNull();
    });

    it('cannot be cancelled once it was sent, so Cancel never leaves a change behind', async () => {
      let answer!: (response: Response) => void;
      const fetcher = bulkFetcher({ bulk: () => new Promise<Response>((resolve) => { answer = resolve; }) as never });
      await selectThreeAndSubmit(fetcher);
      const dialog = screen.getByRole('dialog', { name: 'Reschedule deliverables' });
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(screen.getByRole('dialog', { name: 'Reschedule deliverables' })).toBeInTheDocument();
      await waitFor(() => expect(answer).toBeDefined());
      answer(jsonResp(200, { data: { results: [{ occurrenceId: 'd-1-old', ok: true }] } }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('keeps the date and the ticks when the request failed', async () => {
      await selectThreeAndSubmit(bulkFetcher({ bulk: () => jsonResp(500, { error: 'boom' }) }));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      await waitFor(() => expect(screen.getByTestId('deliverables-bulk-confirm')).toBeEnabled());
      expect(screen.getByTestId('deliverables-bulk-date')).toHaveValue('2026-11-30');
      expect(screen.getByTestId('deliverables-bulk-count')).toHaveTextContent('3 selected');
    });
  });

  describe('ticking rows', () => {
    const third: Deliverable = { ...base, id: 'd-3', name: 'Third' };
    const many = (count: number) => Array.from({ length: count }, (_, i): Deliverable => ({ ...base, id: `d-${i}`, name: `Deliverable ${i}` }));

    it('with Shift ticks the range in the order of the groups, and the box above ticks all', async () => {
      // Drawn: the two of the contract first, the one without a contract last.
      render(<DeliverableTable fetcher={makeFetcher([standalone, base, third])} orgId="org-1" groupByContract selectable />);
      fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
      fireEvent.click(screen.getByTestId('deliverables-table-select-d-3'), { shiftKey: true });
      expect(screen.getByTestId('deliverables-bulk-count')).toHaveTextContent('2 selected');
      expect(screen.getByTestId('deliverables-table-select-d-2')).not.toBeChecked();
      fireEvent.click(screen.getByTestId('deliverables-table-select-page'));
      expect(screen.getByTestId('deliverables-bulk-count')).toHaveTextContent('3 selected');
      fireEvent.click(screen.getByTestId('deliverables-bulk-clear'));
      expect(screen.queryByTestId('deliverables-bulk')).toBeNull();
    });

    it('drops the ticks when the list is of another organization', async () => {
      const fetcher = vi.fn(async () => jsonResp(200, { data: [base] }));
      const { rerender } = render(<DeliverableTable fetcher={fetcher} orgId="org-1" selectable />);
      fireEvent.click(await screen.findByTestId('deliverables-table-select-d-1'));
      rerender(<DeliverableTable fetcher={fetcher} orgId="org-2" selectable />);
      await waitFor(() => expect(screen.getByTestId('deliverables-table-select-d-1')).not.toBeChecked());
      expect(screen.queryByTestId('deliverables-bulk')).toBeNull();
    });

    describe.each([
      ['reschedule', 'Reschedule deliverables'],
      ['move', 'Move deliverables to a contract'],
    ])('an open %s window', (action, title) => {
      const quarterly: Deliverable = { ...base, id: 'd-2', name: 'Quarterly review' };
      const openWith = async (...ids: string[]) => {
        let data = [base, quarterly];
        const fetcher = vi.fn(async (path: string) => jsonResp(200, { data: path.startsWith('/contracts') ? [] : data }));
        const table = (props: Partial<Parameters<typeof DeliverableTable>[0]> = {}) => (
          <DeliverableTable fetcher={fetcher} orgId="org-1" contractId="ct-1" selectable {...props} />
        );
        const { rerender } = render(table());
        for (const id of ids) fireEvent.click(await screen.findByTestId(`deliverables-table-select-${id}`));
        fireEvent.click(screen.getByTestId(`deliverables-bulk-action-${action}`));
        expect(await screen.findByRole('dialog', { name: title })).toBeInTheDocument();
        return {
          fetcher,
          show: (props: Parameters<typeof table>[0]) => rerender(table(props)),
          readAgain: async (next: Deliverable[]) => {
            data = next;
            const reads = fetcher.mock.calls.length;
            rerender(table({ refreshKey: 1 }));
            await waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThan(reads));
            await screen.findByTestId(/^deliverables-table-row-|^deliverables-empty$/);
          },
        };
      };

      it.each([['organization', { orgId: 'org-2' }], ['contract', { contractId: 'ct-2' }]])(
        'closes when the %s changes, and does not come back with the former one', async (_what, other) => {
          const { show } = await openWith('d-1');
          show(other);
          expect(screen.queryByRole('dialog')).toBeNull();
          show({});
          await screen.findByTestId('deliverables-table-row-d-1');
          expect(screen.queryByRole('dialog')).toBeNull();
        });

      it('drops a deliverable that is gone when the list was read again, and closes with the last one', async () => {
        const { readAgain } = await openWith('d-1', 'd-2');
        await readAgain([quarterly]);
        const dialog = screen.getByRole('dialog', { name: title });
        expect(dialog).toHaveTextContent(action === 'move' ? /Selected: 1/ : 'Quarterly review');
        expect(dialog).not.toHaveTextContent('Monthly executive report');
      });

      it('closes when none of its deliverables is left', async () => {
        const { readAgain } = await openWith('d-1');
        await readAgain([quarterly]);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      });
    });

    it('offers each action up to the number its request takes, and says so', async () => {
      render(<DeliverableTable fetcher={makeFetcher(many(101))} orgId="org-1" selectable />);
      await screen.findByTestId('deliverables-table-row-d-0');
      // The ticks stay from page to page: 50, 50 and 1.
      for (const first of ['d-0', 'd-50', 'd-100']) {
        await screen.findByTestId(`deliverables-table-row-${first}`);
        fireEvent.click(screen.getByTestId('deliverables-table-select-page'));
        if (first !== 'd-100') fireEvent.click(screen.getByTestId('deliverables-pager-next'));
      }
      expect(screen.getByTestId('deliverables-bulk-action-reschedule')).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('deliverables-bulk-disabled-reason')).toHaveTextContent('100');
      expect(screen.getByTestId('deliverables-bulk-action-move')).not.toHaveAttribute('aria-disabled');
    });
  });

  it('shows the deliverables without a control to change them to a person who may only read contracts', async () => {
    showEveryColumn('contract.deliverables');
    signIn('read');
    const onSelect = vi.fn();
    render(<DeliverableTable fetcher={makeFetcher([base])} orgId="org-1" selectable onSelect={onSelect} />);
    const row = await screen.findByTestId('deliverables-table-row-d-1');
    for (const id of ['deliverables-table-select-d-1', 'deliverables-table-select-page', 'deliverables-inline-edit-d-1', 'deliverables-menu-d-1']) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
    // Whether the customer sees it stays readable.
    expect(within(row).getByTestId('deliverable-portal-toggle-d-1')).toBeDisabled();
    expect(within(row).getByTestId('deliverable-portal-toggle-d-1')).toBeChecked();
    fireEvent.click(within(row).getByTestId('deliverable-name-d-1'));
    expect(onSelect).toHaveBeenCalled();
  });

  // `break-words` leaves a table cell as wide as its longest word.
  it('one long word of a name breaks inside its cell', async () => {
    signIn('read');
    render(<DeliverableTable fetcher={makeFetcher([base])} orgId="org-1" />);
    await screen.findByTestId('deliverables-table-row-d-1');
    for (const name of screen.getAllByTestId('deliverable-name-d-1')) expect(name).toHaveClass('[overflow-wrap:anywhere]');
  });
});
