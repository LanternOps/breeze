import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractDetail from './ContractDetail';
import * as contractsApi from '../../lib/api/contracts';
import type { ContractDetail as ContractDetailData } from '../../lib/api/contracts';
import { navigateTo } from '@/lib/navigation';

// Post-merge review #10 (multi-currency wave 3, #3775): a catalog line with no
// price in the contract's currency is still billed — at the contract line's
// stamped snapshot — and the generate route reports it as `priceBookGaps`. The
// manual "Generate now" UI must surface that to the operator instead of a bare
// success toast; the permitted fallback is never silent.

type Perm = { resource: string; action: string };
const state = vi.hoisted(() => ({ permissions: [] as Perm[] }));
const showToast = vi.hoisted(() => vi.fn());

vi.mock('../../stores/auth', () => ({
  // The shared list of deliverables reads the organization store.
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) =>
      selector({ user: { permissions: state.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/contracts')>();
  return {
    ...actual,
    contractTransition: vi.fn(),
    generateContractInvoice: vi.fn(),
    getContractEstimate: vi.fn(),
  };
});

const resp = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const detail: ContractDetailData = {
  autopayEnabled: false,
  contract: {
    autopayExcluded: false,
    id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Acme MSA', status: 'active',
    billingTiming: 'advance', intervalMonths: 1, startDate: '2026-06-01', endDate: null,
    nextBillingAt: '2026-07-01', autoIssue: false, autoRenew: false, renewalTermMonths: null, renewalNoticeDays: null,
    currencyCode: 'EUR', notes: null, terms: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  lines: [
    {
      id: 'cl-1', contractId: 'ct-1', orgId: 'org-1', lineType: 'flat', description: 'Managed endpoint',
      catalogItemId: 'cat-1', unitPrice: '80.00', manualQuantity: null,
      includedQuantity: null, overageMode: null, overageUnitPrice: null,
      siteId: null, siteName: null, site: null, deviceRoles: null,
      deviceGroupId: null, deviceGroupName: null, deviceGroup: null, taxable: true,
      sortOrder: 0, createdAt: '2026-06-01T00:00:00Z',
    },
  ],
  periods: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = [{ resource: 'contracts', action: 'manage' }];
  (contractsApi.getContractEstimate as ReturnType<typeof vi.fn>).mockResolvedValue(
    resp({ data: { currencyCode: 'EUR', periodTotal: '80.00', lines: [], uncoveredDevices: null, overages: [] } }),
  );
});

async function generate() {
  fireEvent.click(await screen.findByTestId('generate-now-btn'));
  fireEvent.click(await screen.findByTestId('contract-generate-confirm'));
}
const withContract = (over: Partial<ContractDetailData['contract']>, rest: Partial<ContractDetailData> = {}): ContractDetailData =>
  ({ ...detail, ...rest, contract: { ...detail.contract, ...over } });

describe('ContractDetail — generate now asks first (F7)', () => {
  const generated = () => resp({ data: { generated: true, invoiceId: 'inv-1', autoIssue: false, priceBookGaps: [] } });

  it('sends nothing on the first press and names the contract, the period and a draft', async () => {
    render(<ContractDetail detail={detail} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('generate-now-btn'));
    const question = await screen.findByTestId('contract-generate-question');
    expect(question).toHaveTextContent('Acme MSA');
    expect(question).toHaveTextContent('7/1/2026 – 8/1/2026');
    expect(question).toHaveTextContent(/draft invoice/i);
    expect(question).not.toHaveTextContent(/issues it/i);
    expect(contractsApi.generateContractInvoice).not.toHaveBeenCalled();
  });

  it('says that an auto-issue contract issues the invoice and emails the customer', async () => {
    render(<ContractDetail detail={withContract({ autoIssue: true })} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('generate-now-btn'));
    const question = await screen.findByTestId('contract-generate-question');
    expect(question).toHaveTextContent(/issues it and emails it to the customer/i);
    // The server issues it also when it can mail nobody, and answers as if all went well.
    expect(question).toHaveTextContent(/without a billing contact, .* not emailed/i);
    expect(question).toHaveTextContent(/automatic payment .* notice/i);
  });

  it('names the period that just ended for a contract billed in arrears', async () => {
    render(<ContractDetail detail={withContract({ billingTiming: 'arrears' })} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('generate-now-btn'));
    expect(await screen.findByTestId('contract-generate-question')).toHaveTextContent('6/1/2026 – 7/1/2026');
  });

  it.each([
    ['not due yet', withContract({ nextBillingAt: '2999-01-01', startDate: '2998-01-01' }), /no invoice is made before/i],
    ['past its end', withContract({ endDate: '2026-07-01' }), /marks the contract as expired/i],
    ['waiting on its renewal', withContract({ endDate: '2026-07-01', autoRenew: true, renewalTermMonths: 12 }), /until it is renewed/i],
    ['without lines', withContract({}, { lines: [] }), /no lines/i],
  ])('says what happens when the contract is %s', async (_name, d, text) => {
    render(<ContractDetail detail={d} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('generate-now-btn'));
    const question = await screen.findByTestId('contract-generate-question');
    expect(question).toHaveTextContent('Acme MSA');
    expect(question).toHaveTextContent(text);
  });

  it('says when the invoice was made but not issued or emailed', async () => {
    vi.mocked(contractsApi.generateContractInvoice).mockResolvedValue(resp({ data: { generated: true, invoiceId: 'inv-1', autoIssue: true, emailSent: false } }));
    render(<ContractDetail detail={withContract({ autoIssue: true })} onChanged={vi.fn()} />);
    await generate();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/issuing or emailing it failed/i) })));
    expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-1');
  });

  it('two quick presses on the question send one request', async () => {
    vi.mocked(contractsApi.generateContractInvoice).mockImplementation(async () => generated());
    render(<ContractDetail detail={detail} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('generate-now-btn'));
    const confirm = await screen.findByTestId('contract-generate-confirm');
    act(() => { confirm.click(); confirm.click(); });
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(contractsApi.generateContractInvoice).toHaveBeenCalledTimes(1);
  });

  it('closes the question when another contract comes on the page', async () => {
    const view = render(<ContractDetail detail={detail} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('generate-now-btn'));
    await screen.findByTestId('contract-generate-question');
    view.rerender(<ContractDetail detail={withContract({ id: 'ct-2', name: 'Other' })} onChanged={vi.fn()} />);
    expect(screen.queryByTestId('contract-generate-question')).toBeNull();
  });

  it('says that the result is not known when no answer came, reads again and does not repeat it', async () => {
    vi.mocked(contractsApi.generateContractInvoice).mockRejectedValue(new TypeError('Failed to fetch'));
    const onChanged = vi.fn();
    render(<ContractDetail detail={detail} onChanged={onChanged} />);
    await generate();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(contractsApi.generateContractInvoice).toHaveBeenCalledTimes(1);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it("shows the server's message on a refusal and goes nowhere", async () => {
    vi.mocked(contractsApi.generateContractInvoice).mockResolvedValue(resp({ error: 'Line bills a deleted site', code: 'SITE_DELETED' }, false));
    render(<ContractDetail detail={detail} onChanged={vi.fn()} />);
    await generate();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Line bills a deleted site' })));
    expect(navigateTo).not.toHaveBeenCalled();
  });
});

describe('ContractDetail — generate now surfaces price-book gaps', () => {
  it('warns with the affected lines + currency when the API reports priceBookGaps, then navigates', async () => {
    vi.mocked(contractsApi.generateContractInvoice).mockResolvedValue(resp({
      data: {
        generated: true, invoiceId: 'inv-1', autoIssue: false,
        priceBookGaps: [
          { contractLineId: 'cl-1', catalogItemId: 'cat-1', itemName: 'Managed endpoint', currencyCode: 'EUR' },
          { contractLineId: 'cl-2', catalogItemId: 'cat-2', itemName: 'Backup', currencyCode: 'EUR' },
        ],
      },
    }));
    render(<ContractDetail detail={detail} onChanged={vi.fn()} />);
    await generate();

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    const warning = showToast.mock.calls.map((c) => c[0] as { type: string; message: string }).find((a) => a.type === 'warning')!;
    expect(warning.message).toContain('2 catalog line(s)');
    expect(warning.message).toContain('EUR');
    expect(warning.message).toContain('Managed endpoint');
    expect(warning.message).toContain('Backup');
    expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-1');
  });

  it('shows only the success toast (no warning) when priceBookGaps is empty', async () => {
    vi.mocked(contractsApi.generateContractInvoice).mockResolvedValue(resp({
      data: { generated: true, invoiceId: 'inv-1', autoIssue: false, priceBookGaps: [] },
    }));
    render(<ContractDetail detail={detail} onChanged={vi.fn()} />);
    await generate();

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-1'));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
});

// #9508: a 200 with `generated: false` + `skipped` is NOT an invoice. The toast
// must name the reason, never claim "Invoice generated", and never navigate.
describe('ContractDetail — generate now reports skipped outcomes (#9508)', () => {
  const cases: Array<[string, RegExp]> = [
    ['already_billed', /already (been )?billed/i],
    ['not_due', /not due/i],
    ['renewal_pending', /renewal/i],
    ['expired', /expired/i],
    ['some_future_reason', /no invoice was generated/i],
    [undefined as unknown as string, /no invoice was generated/i], // generated:false, no reason
  ];
  it.each(cases)('skipped=%s → reason toast, no success toast, no navigation', async (skipped, pattern) => {
    vi.mocked(contractsApi.generateContractInvoice).mockResolvedValue(resp({
      data: { generated: false, autoIssue: false, skipped, priceBookGaps: [], uncoveredDevices: null, overages: [] },
    }));
    const onChanged = vi.fn();
    render(<ContractDetail detail={detail} onChanged={onChanged} />);
    await generate();

    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const toasts = showToast.mock.calls.map((c) => c[0] as { type: string; message: string });
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.type).toBe('warning');
    expect(toasts[0]!.message).toMatch(pattern);
    expect(toasts[0]!.message).not.toBe('Invoice generated');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();
  });
});
