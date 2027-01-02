import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractDetail from './ContractDetail';
import * as contractsApi from '../../lib/api/contracts';
import type { ContractBillingPeriod, ContractDetail as ContractDetailData, ContractLine } from '../../lib/api/contracts';

// What a contract page points at is shown by its name, and leads there: the
// invoice of a period, the site and group of a line, the rows that block a
// change of currency.
vi.mock('../../stores/auth', () => ({
  // The shared list of deliverables reads the organization store.
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: 'contracts', action: 'manage' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../agreements/SignedAgreementsPage', () => ({ default: () => null }));
vi.mock('./ContractDeliverablesSection', () => ({ default: () => null }));
vi.mock('../../lib/api/contracts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/contracts')>()),
  getContractEstimate: vi.fn(), changeContractCurrency: vi.fn(),
}));

const SITE = '11111111-1111-4111-8111-111111111111';
const GROUP = '22222222-2222-4222-8222-222222222222';
const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const line = (over: Partial<ContractLine>): ContractLine => ({
  id: 'l1', contractId: 'ct-1', orgId: 'org-1', lineType: 'per_device', description: 'Device', catalogItemId: null,
  unitPrice: '10.00', manualQuantity: null, includedQuantity: null, overageMode: null, overageUnitPrice: null,
  siteId: null, siteName: null, site: null, deviceRoles: null, deviceGroupId: null, deviceGroupName: null,
  deviceGroup: null, taxable: false, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z', ...over,
});
const period = (over: Partial<ContractBillingPeriod>): ContractBillingPeriod => ({
  id: 'p1', contractId: 'ct-1', orgId: 'org-1', periodStart: '2026-06-01', periodEnd: '2026-07-01', invoiceId: 'inv-1',
  generatedAt: '2026-06-01T00:00:00Z', snapshotDeviceTotal: null, uncoveredTotal: null, flaggedTotal: null, billedOverageTotal: null,
  ...over,
} as ContractBillingPeriod);
const detail = (over: Partial<ContractDetailData> = {}): ContractDetailData => ({
  autopayEnabled: false,
  contract: {
    autopayExcluded: false, id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Acme MSA', status: 'active',
    billingTiming: 'advance', intervalMonths: 1, startDate: '2026-06-01', endDate: null, nextBillingAt: '2026-07-01',
    autoIssue: false, autoRenew: false, renewalTermMonths: null, renewalNoticeDays: null, currencyCode: 'USD',
    notes: null, terms: null, createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  lines: [], periods: [], ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(contractsApi.getContractEstimate).mockResolvedValue(resp({ data: { currencyCode: 'USD', periodTotal: '0.00', lines: [], uncoveredDevices: null, overages: [] } }));
});

describe('ContractDetail names what it points at', () => {
  it('shows the number of the invoice of a period (F9)', () => {
    render(<ContractDetail onChanged={vi.fn()} detail={detail({ periods: [
      period({ invoiceNumber: 'INV-0042', invoiceStatus: 'sent' }),
      period({ id: 'p2', invoiceId: 'inv-2', invoiceNumber: null, invoiceStatus: 'draft' }),
      period({ id: 'p3', invoiceId: 'inv-3', invoiceNumber: null, invoiceStatus: null }),
    ] })} />);
    expect(screen.getByTestId('period-invoice-link-p1')).toHaveTextContent('INV-0042');
    expect(screen.getByTestId('period-invoice-link-p1')).toHaveAttribute('href', '/billing/invoices/inv-1');
    expect(screen.getByTestId('period-invoice-link-p2')).toHaveTextContent('Draft invoice');
    expect(screen.getByTestId('period-invoice-link-p3')).toHaveTextContent('View invoice');
  });

  it('says above the table how many lines there are', () => {
    const { rerender } = render(<ContractDetail onChanged={vi.fn()} detail={detail({ lines: [line({}), line({ id: 'l2' })] })} />);
    expect(screen.getByTestId('contract-detail-lines-count')).toHaveTextContent('2 lines');
    rerender(<ContractDetail onChanged={vi.fn()} detail={detail()} />);
    expect(screen.queryByTestId('contract-detail-lines-count')).toBeNull();
  });

  it('links the site and the device group of a line (F10)', () => {
    render(<ContractDetail onChanged={vi.fn()} detail={detail({ lines: [
      line({ siteId: SITE, siteName: 'HQ', site: { id: SITE, name: 'HQ' } }),
      line({ id: 'l2', lineType: 'per_device_group', deviceGroupId: GROUP, deviceGroupName: 'Servers', deviceGroup: { id: GROUP, name: 'Servers', type: 'static' } }),
      line({ id: 'l3', siteName: 'Old office' }),
      line({ id: 'l4', lineType: 'per_device_group', deviceGroupName: 'Gone' }),
    ] })} />);
    expect(within(screen.getByTestId('contract-detail-line-site-l1')).getByRole('link')).toHaveAttribute('href', `/sites/${SITE}`);
    expect(within(screen.getByTestId('contract-detail-line-group-l2')).getByRole('link', { name: /Servers/ }).getAttribute('href')).toMatch(/^\/devices#/);
    expect(within(screen.getByTestId('contract-detail-line-site-l3')).queryByRole('link')).toBeNull();
    expect(within(screen.getByTestId('contract-detail-line-group-l4')).queryByRole('link')).toBeNull();
  });

  it('lists rows that block a change of currency by what a person can recognise (F8)', async () => {
    const base = { invoiceId: null, invoiceNumber: null, invoiceStatus: null, invoiceTotal: null, currencyCode: null, invoiceCreatedAt: null, periodStart: null, periodEnd: null, description: null };
    vi.mocked(contractsApi.changeContractCurrency).mockResolvedValue(resp({
      error: 'blocked', code: 'UNBILLED_MONETARY_ROWS',
      details: { draftInvoiceIds: ['inv-1', 'inv-9'], rows: [
        { ...base, id: 'inv-1', invoiceId: 'inv-1', invoiceStatus: 'draft', invoiceTotal: '80.00', currencyCode: 'USD', periodStart: '2026-06-01', periodEnd: '2026-07-01' },
      ] },
    }, 409));
    render(<ContractDetail onChanged={vi.fn()} detail={detail()} />);
    fireEvent.click(await screen.findByTestId('contract-currency-open'));
    fireEvent.change(await screen.findByTestId('contract-currency-select'), { target: { value: 'EUR' } });
    fireEvent.click(screen.getByTestId('contract-currency-mode-clear'));
    fireEvent.click(screen.getByTestId('contract-currency-confirm-check'));
    fireEvent.click(screen.getByTestId('contract-currency-submit'));
    const row = await screen.findByTestId('contract-currency-blocker-inv-1');
    expect(within(row).getByRole('link', { name: 'Draft invoice' })).toHaveAttribute('href', '/billing/invoices/inv-1');
    expect(row).toHaveTextContent('6/1/2026 – 7/1/2026');
    expect(row).toHaveTextContent('$80.00');
    expect(row).not.toHaveTextContent('inv-1');
    // One that the answer did not describe stays reachable, still without a bare id as its text.
    const other = screen.getByTestId('contract-currency-blocker-inv-9');
    expect(within(other).getByRole('link', { name: 'View invoice' })).toHaveAttribute('href', '/billing/invoices/inv-9');
  });

  it('names a blocking line and a blocking period', async () => {
    const base = { invoiceId: null, invoiceNumber: null, invoiceStatus: null, invoiceTotal: null, currencyCode: null, invoiceCreatedAt: null, periodStart: null, periodEnd: null, description: null };
    const submit = async () => {
      fireEvent.click(await screen.findByTestId('contract-currency-open'));
      fireEvent.change(await screen.findByTestId('contract-currency-select'), { target: { value: 'EUR' } });
      fireEvent.click(screen.getByTestId('contract-currency-mode-clear'));
      fireEvent.click(screen.getByTestId('contract-currency-confirm-check'));
      fireEvent.click(screen.getByTestId('contract-currency-submit'));
    };
    vi.mocked(contractsApi.changeContractCurrency).mockResolvedValueOnce(resp({
      error: 'blocked', code: 'ORPHANED_CONTRACT_SOURCE',
      details: { lineIds: ['l-1'], rows: [{ ...base, id: 'l-1', invoiceId: 'inv-5', invoiceNumber: 'INV-5', invoiceStatus: 'draft', description: 'Backup' }] },
    }, 409)).mockResolvedValueOnce(resp({
      error: 'blocked', code: 'ORPHANED_BILLING_PERIOD',
      details: { billingPeriodIds: ['bp-1'], rows: [{ ...base, id: 'bp-1', periodStart: '2026-06-01', periodEnd: '2026-07-01' }] },
    }, 409));
    render(<ContractDetail onChanged={vi.fn()} detail={detail()} />);
    await submit();
    const blockingLine = await screen.findByTestId('contract-currency-blocker-l-1');
    expect(blockingLine).toHaveTextContent('Backup');
    expect(within(blockingLine).getByRole('link', { name: 'INV-5' })).toHaveAttribute('href', '/billing/invoices/inv-5');
    fireEvent.click(screen.getByTestId('contract-currency-submit'));
    await waitFor(() => expect(screen.getByTestId('contract-currency-blocker-bp-1')).toHaveTextContent('6/1/2026 – 7/1/2026'));
  });
});
