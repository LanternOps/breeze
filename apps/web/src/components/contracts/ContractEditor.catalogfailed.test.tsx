import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractEditor from './ContractEditor';
import type { ContractDetail } from '../../lib/api/contracts';
import { fetchWithAuth } from '../../stores/auth';
import { listCatalog } from '../../lib/api/catalog';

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
vi.mock('../../lib/api/catalog', async (orig) => ({
  ...(await orig<typeof import('../../lib/api/catalog')>()),
  listCatalog: vi.fn(),
}));

const resp = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const item = {
  id: 'cat-1', partnerId: 'p1', itemType: 'service', name: 'Managed workstation', sku: 'MW-1', description: null,
  isBundle: false, isActive: true, prices: [{ currencyCode: 'USD', unitPrice: '50.00' }],
};
const line = {
  id: 'cl-1', contractId: 'ct-1', orgId: 'org-1', lineType: 'flat', description: 'Base fee', catalogItemId: null,
  unitPrice: '10.00', manualQuantity: null, siteId: null, taxable: false, sortOrder: 0, deviceRoles: null, deviceGroupId: null,
  includedQuantity: null, overageMode: null, overageUnitPrice: null, createdAt: '',
};
const draft = {
  autopayEnabled: false,
  contract: {
    autopayExcluded: false,
    id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Acme MSA', status: 'draft',
    billingTiming: 'advance', intervalMonths: 1, startDate: '2026-06-01', endDate: null,
    nextBillingAt: null, autoIssue: false, autoRenew: false, renewalTermMonths: null, renewalNoticeDays: null,
    currencyCode: 'USD', notes: null, terms: null, createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  lines: [line], periods: [],
} as unknown as ContractDetail;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    if (String(url).startsWith('/orgs/organizations')) return resp({ data: [{ id: 'org-1', name: 'Acme' }] });
    if (String(url).includes('/estimate')) return resp({ data: { currencyCode: 'USD', periodTotal: '0.00', lines: [] } });
    return resp({ data: [] });
  });
});

describe('ContractEditor when the sites could not be read', () => {
  const siteLine = { ...line, lineType: 'per_device', siteId: 'site-1' };
  const withSites = (sites: () => Promise<Response>) => vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    if (String(url).startsWith('/orgs/organizations')) return resp({ data: [{ id: 'org-1', name: 'Acme' }] });
    if (String(url).includes('/estimate')) return resp({ data: { currencyCode: 'USD', periodTotal: '0.00', lines: [] } });
    if (String(url).startsWith('/orgs/sites')) return sites();
    return resp({ data: [] });
  });
  beforeEach(() => { vi.mocked(listCatalog).mockResolvedValue(resp({ data: [] })); });

  it('blocks a per-device line instead of offering only "All sites", and opens it on Retry', async () => {
    withSites(async () => resp({}, 500));
    render(<ContractEditor detail={draft} onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId('contract-line-type'), { target: { value: 'per_device' } });
    fireEvent.change(screen.getByTestId('contract-line-desc'), { target: { value: 'Managed device' } });
    const error = await screen.findByTestId('contract-line-site-error');
    expect(screen.getByTestId('contract-line-site')).toBeDisabled();
    expect(screen.getByTestId('add-line-btn')).toBeDisabled();

    withSites(async () => resp({ data: [{ id: 'site-1', name: 'Main office' }] }));
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('contract-line-site')).toBeEnabled());
    expect(screen.getByRole('option', { name: 'Main office' })).toBeInTheDocument();
    expect(screen.getByTestId('add-line-btn')).toBeEnabled();
  });

  it('does not show the stored site of a line as "All sites"', async () => {
    withSites(async () => resp({}, 500));
    render(<ContractEditor detail={{ ...draft, lines: [siteLine] } as unknown as ContractDetail} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('line-edit-0'));
    expect(await screen.findByTestId('line-edit-site-error-0')).toBeInTheDocument();
    expect(screen.getByTestId('line-edit-site-0')).toBeDisabled();
    expect(screen.getByTestId('line-edit-site-0')).toHaveValue('site-1');
  });
});

describe('ContractEditor when the catalog could not be read', () => {
  it.each([
    ['a refusal', () => vi.mocked(listCatalog).mockResolvedValue(resp({}, 500))],
    ['a lost connection', () => vi.mocked(listCatalog).mockRejectedValue(new Error('offline'))],
    ['an answer without a list', () => vi.mocked(listCatalog).mockResolvedValue(resp({}))],
  ])('shows the catalog field with the error in the add form after %s, and reads again on Retry', async (_name, fail) => {
    fail();
    render(<ContractEditor detail={draft} onChanged={vi.fn()} />);
    const error = await screen.findByTestId('contract-line-catalog-error');
    expect(error).toHaveTextContent('could not be read');
    expect(screen.getByText('Link catalog item (optional)')).toBeInTheDocument();

    vi.mocked(listCatalog).mockResolvedValue(resp({ data: [item] }));
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('contract-line-catalog-picker')).toBeInTheDocument();
    expect(screen.queryByTestId('contract-line-catalog-error')).toBeNull();
  });

  it('shows the same in the edit form of a line', async () => {
    vi.mocked(listCatalog).mockResolvedValue(resp({}, 500));
    render(<ContractEditor detail={draft} onChanged={vi.fn()} />);
    await screen.findByTestId('contract-line-catalog-error');
    fireEvent.click(screen.getByTestId('line-edit-0'));
    const error = await screen.findByTestId('line-edit-catalog-error-0');
    vi.mocked(listCatalog).mockResolvedValue(resp({ data: [item] }));
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('line-edit-catalog-picker-0')).toBeInTheDocument());
  });

  it('keeps the field away when the catalog was read and is empty', async () => {
    vi.mocked(listCatalog).mockResolvedValue(resp({ data: [] }));
    render(<ContractEditor detail={draft} onChanged={vi.fn()} />);
    await waitFor(() => expect(listCatalog).toHaveBeenCalled());
    await screen.findByTestId('contract-line-price');
    expect(screen.queryByTestId('contract-line-catalog-error')).toBeNull();
    expect(screen.queryByTestId('contract-line-catalog-picker')).toBeNull();
  });
});
