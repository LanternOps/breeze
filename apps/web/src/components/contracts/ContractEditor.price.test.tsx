import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractEditor from './ContractEditor';
import { fetchWithAuth } from '../../stores/auth';
import * as api from '../../lib/api/contracts';
import type { ContractLine } from '../../lib/api/contracts';

// A price the server cannot store is explained at the field, in the reader's
// words, instead of coming back as the validator's own text.

// The signed agreements under the lines read on their own; not under test here.
vi.mock('./ContractAgreementsSection', () => ({ default: () => null }));
vi.mock('../../stores/auth', () => ({
  // The shared list of deliverables reads the organization store.
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../catalog/CatalogItemPicker', () => ({ default: () => null }));
vi.mock('../../lib/api/catalog', () => ({
  listCatalog: vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) }),
  resolveCatalogPrice: vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: null }) }),
}));
vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/contracts')>();
  return {
    ...actual,
    createContract: vi.fn(), updateContract: vi.fn(), addContractLine: vi.fn(),
    removeContractLine: vi.fn(), updateContractLine: vi.fn(), contractTransition: vi.fn(),
    getContractEstimate: vi.fn(),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const resp = (payload: unknown, ok = true, status = ok ? 200 : 400): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const contract = {
  autopayExcluded: false,
  id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Acme MSA', status: 'draft', billingTiming: 'advance',
  intervalMonths: 1, startDate: '2026-06-01', endDate: null, nextBillingAt: null, autoIssue: false, autoRenew: false,
  renewalTermMonths: null, renewalNoticeDays: null, currencyCode: 'USD', notes: null, terms: null,
  createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
} as const;

const manualLine: ContractLine = {
  id: 'l1', contractId: 'ct-1', orgId: 'org-1', lineType: 'manual', description: 'Licenses',
  catalogItemId: null, unitPrice: '10.00', manualQuantity: '3.00',
  includedQuantity: null, overageMode: null, overageUnitPrice: null, siteId: null, siteName: null, deviceRoles: null,
  deviceGroupId: null, deviceGroupName: null, deviceGroup: null, site: null, taxable: false, sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
};

const PRICE_INVALID = 'Enter a price of 0 or more, with up to 2 decimals (for example 12.50) and at most 10 digits before them.';

function renderEdit(lines: ContractLine[] = []) {
  return render(
    <ContractEditor detail={{ autopayEnabled: false, contract: contract as any, lines, periods: [] }} onChanged={vi.fn()} />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/orgs/organizations')) return resp({ data: [{ id: 'org-1', name: 'Acme' }] });
    if (url.startsWith('/orgs/sites')) return resp({ data: [] });
    return resp({ data: {} });
  });
  (api.getContractEstimate as any).mockResolvedValue(resp({
    data: { currencyCode: 'USD', periodTotal: '0.00', lines: [], uncoveredDevices: null, overages: [] },
  }));
  (api.addContractLine as any).mockResolvedValue(resp({ data: { id: 'line-1' } }));
});

describe('ContractEditor: the unit price of a new line', () => {
  it.each(['', '12.345', '-1', '12345678901'])('refuses "%s" at the field', (price) => {
    renderEdit();
    fireEvent.change(screen.getByTestId('contract-line-desc'), { target: { value: 'Licenses' } });
    fireEvent.change(screen.getByTestId('contract-line-price'), { target: { value: price } });
    expect(screen.getByTestId('contract-line-price-error')).toHaveTextContent(PRICE_INVALID);
    expect(screen.getByTestId('contract-line-price')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('add-line-btn')).toBeDisabled();
  });

  it('sends a price the server can store', async () => {
    renderEdit();
    fireEvent.change(screen.getByTestId('contract-line-desc'), { target: { value: 'Licenses' } });
    fireEvent.change(screen.getByTestId('contract-line-price'), { target: { value: '12.5' } });
    expect(screen.queryByTestId('contract-line-price-error')).toBeNull();
    fireEvent.click(screen.getByTestId('add-line-btn'));
    await waitFor(() => expect(api.addContractLine).toHaveBeenCalled());
  });
});

describe('ContractEditor: the unit price of a line being edited', () => {
  it('says why Save is off', () => {
    renderEdit([manualLine]);
    fireEvent.click(screen.getByTestId('line-edit-0'));
    fireEvent.change(screen.getByTestId('line-edit-price-0'), { target: { value: '9.999' } });
    expect(screen.getByTestId('line-edit-price-error-0')).toHaveTextContent(PRICE_INVALID);
  });
});
