import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';

// Mock fetchWithAuth — called directly for loadOrgs.
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (original) => ({ ...await original<object>(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

const listContracts = vi.fn();
vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/contracts')>();
  return { ...orig, listContracts: (...a: unknown[]) => listContracts(...a) };
});

import { ContractsList } from './ContractsList';

const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const base = {
  partnerId: 'p1',
  billingTiming: 'advance' as const,
  currencyCode: 'USD',
  endDate: null,
  autoIssue: false,
  autoRenew: false,
  renewalTermMonths: null,
  renewalNoticeDays: null,
  createdBy: null,
  notes: null,
  terms: null,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
};

const ALPHA = {
  ...base,
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  orgId: 'o1',
  name: 'Alpha Retainer',
  status: 'active' as const,
  intervalMonths: 1,
  nextBillingAt: '2026-02-01',
  startDate: '2026-01-01',
  estimatedPeriodValue: '100.00',
};

const ZETA = {
  ...base,
  id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  orgId: 'o2',
  name: 'Zeta Support',
  status: 'active' as const,
  intervalMonths: 3,
  nextBillingAt: '2026-03-01',
  startDate: '2026-02-01',
  estimatedPeriodValue: '900.00',
};

const ORGS = [
  { id: 'o1', name: 'Acme Corp' },
  { id: 'o2', name: 'Globex' },
];

describe('ContractsList — search, sort & skeleton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    fetchWithAuth.mockResolvedValue(json({ data: ORGS }));
  });

  it('renders a skeleton (not a spinner) while loading', async () => {
    // Never-resolving load keeps the component in the loading state.
    listContracts.mockReturnValue(new Promise(() => {}));
    render(<ContractsList />);

    expect(await screen.findByTestId('contracts-state-loading')).toBeInTheDocument();
  });

  it('discloses how many active contracts the monthly amount leaves out', async () => {
    listContracts.mockResolvedValue(json({ data: [ALPHA] }));
    const answer = (excludedCount: number) => fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/contracts/totals')
      ? json({ data: { totalCount: 2, activeCount: 2, excludedCount, monthlyRecurring: [{ currencyCode: 'USD', amount: '100.00' }], fallbackCurrencyCode: 'USD' } })
      : json({ data: ORGS })));
    answer(1);
    const { unmount } = render(<ContractsList />);
    expect(await screen.findByTestId('contracts-mrr-strip')).toHaveTextContent('$100.00');
    expect(screen.getByTestId('contracts-summary-excluded')).toHaveTextContent('Excludes 1 contract(s) whose estimate is unavailable');

    unmount();
    answer(0);
    render(<ContractsList />);
    await screen.findByTestId('contracts-mrr-strip');
    expect(screen.queryByTestId('contracts-summary-excluded')).not.toBeInTheDocument();
  });

  it('exposes estimate failures to screen readers and omits failure cues for healthy contracts', async () => {
    const degraded = {
      ...ZETA,
      estimateError: 'GROUP_EVALUATION_FAILED' as const,
    };
    listContracts.mockResolvedValue(json({ data: [ALPHA, degraded] }));
    render(<ContractsList />);

    await screen.findByTestId('contracts-table');
    const explanation = 'Estimate unavailable: a device group on this contract could not be evaluated';
    const degradedCell = within(screen.getByTestId('contracts-table')).getByTestId(`contract-estimate-${degraded.id}`);
    const healthyCell = within(screen.getByTestId('contracts-table')).getByTestId(`contract-estimate-${ALPHA.id}`);
    expect(within(degradedCell).getByText(explanation)).toHaveClass('sr-only');
    expect(within(healthyCell).queryByText(explanation)).not.toBeInTheDocument();
  });

  it('exposes a focusable link to the contract detail so keyboard users can open it', async () => {
    listContracts.mockResolvedValue(json({ data: [ALPHA] }));
    render(<ContractsList />);

    await screen.findByTestId('contracts-table');
    const link = within(screen.getByTestId('contracts-table')).getByTestId(`contract-row-link-${ALPHA.id}`);
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', `/contracts/${ALPHA.id}`);
    expect(link).toHaveTextContent('Alpha Retainer');
    expect(link.getAttribute('tabindex')).not.toBe('-1');
  });

  it('marks the active sort header with aria-sort', async () => {
    listContracts.mockResolvedValue(json({ data: [ALPHA, ZETA] }));
    render(<ContractsList />);

    await screen.findByTestId('contracts-table');
    const nameHeader = screen.getByTestId('contracts-table-sort-name').closest('th')!;
    expect(nameHeader).toHaveAttribute('aria-sort', 'none');

    fireEvent.click(screen.getByTestId('contracts-table-sort-name'));
    await waitFor(() => {
      expect(screen.getByTestId('contracts-table-sort-name').closest('th')).toHaveAttribute('aria-sort', 'ascending');
    });
  });

  it('clears the URL fragment cleanly (no bare "#") when filters are reset', async () => {
    listContracts.mockResolvedValue(json({ data: [ALPHA, ZETA] }));
    render(<ContractsList />);

    await screen.findByTestId('contracts-table');
    fireEvent.click(screen.getByTestId('contracts-filter-quick-active'));
    await waitFor(() => expect(listContracts).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'active' })));
    expect(window.location.hash).toContain('filters=');

    fireEvent.click(screen.getByTestId('contracts-filter-quick-active'));
    // Assert on the full href, NOT `location.hash`: jsdom reports `location.hash`
    // as '' even when a bare '#' dangles on the href, so a `.hash` check would
    // pass against the old buggy `location.hash = ''` clear too (vacuous). The
    // residue lives on the href, so that's what must be free of '#'.
    expect(window.location.href).not.toContain('#');
  });

  // The order itself is the server's (billingListPaging.integration.test.ts in the API).
  it.each(['name', 'org', 'status', 'start', 'estimate'])('asks the server for the %s order, A to Z first and then the other way', async (key) => {
    listContracts.mockResolvedValue(json({ data: [ZETA, ALPHA] }));
    render(<ContractsList />);
    await screen.findByTestId('contracts-table');
    for (const dir of ['asc', 'desc']) {
      fireEvent.click(screen.getByTestId(`contracts-table-sort-${key}`));
      await waitFor(() => expect(listContracts).toHaveBeenLastCalledWith(expect.objectContaining({ sort: key, dir })));
    }
    // Rows are shown in the order they came.
    const ids = screen.getAllByTestId(/^contracts-table-row-/).map((r) => r.getAttribute('data-testid'));
    expect(ids).toEqual([`contracts-table-row-${ZETA.id}`, `contracts-table-row-${ALPHA.id}`]);
  });
});
