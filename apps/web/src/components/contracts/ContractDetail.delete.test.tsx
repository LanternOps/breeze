import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractDetail from './ContractDetail';
import * as contractsApi from '../../lib/api/contracts';
import type { ContractDetail as ContractDetailData } from '../../lib/api/contracts';

// Auth mock (same pattern as ContractDetail.permissions.test.tsx)
type Perm = { resource: string; action: string };
const state = vi.hoisted(() => ({ permissions: [] as Perm[] }));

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
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

vi.mock('../../lib/api/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/contracts')>();
  return {
    ...actual,
    contractTransition: vi.fn(),
    generateContractInvoice: vi.fn(),
    getContractEstimate: vi.fn(),
    deleteContract: vi.fn(),
  };
});

const resp = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const draftDetail: ContractDetailData = {
  autopayEnabled: false,
  contract: {
    autopayExcluded: false,
    id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Acme MSA', status: 'draft',
    billingTiming: 'advance', intervalMonths: 1, startDate: '2026-06-01', endDate: null,
    nextBillingAt: null, autoIssue: false, autoRenew: false, renewalTermMonths: null, renewalNoticeDays: null,
    currencyCode: 'USD', notes: null, terms: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  lines: [],
  periods: [],
};

const activeDetail: ContractDetailData = {
  ...draftDetail,
  contract: { ...draftDetail.contract, status: 'active' },
};

beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = [{ resource: 'contracts', action: 'write' }];
  (contractsApi.getContractEstimate as ReturnType<typeof vi.fn>).mockResolvedValue(
    resp({ data: { currencyCode: 'USD', periodTotal: '0.00', lines: [] } }),
  );
});

describe('ContractDetail — delete action', () => {
  it('shows the Delete draft button for a draft contract when the user has contracts:write', async () => {
    render(<ContractDetail detail={draftDetail} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('contract-detail')).toBeInTheDocument());
    expect(screen.getByTestId('contract-delete-open')).toBeInTheDocument();
  });

  it('hides the Delete draft button on a non-draft contract', async () => {
    render(<ContractDetail detail={activeDetail} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('contract-detail')).toBeInTheDocument());
    expect(screen.queryByTestId('contract-delete-open')).not.toBeInTheDocument();
  });

  it('hides the Delete draft button when the user lacks contracts:write', async () => {
    state.permissions = [{ resource: 'contracts', action: 'read' }];
    render(<ContractDetail detail={draftDetail} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('contract-detail')).toBeInTheDocument());
    expect(screen.queryByTestId('contract-delete-open')).not.toBeInTheDocument();
  });

  it('deletes a draft contract and navigates to the contracts list', async () => {
    const deleteContract = vi.mocked(contractsApi.deleteContract);
    deleteContract.mockResolvedValue(resp({ data: null }));

    const { navigateTo } = await import('@/lib/navigation');
    const navigateMock = vi.mocked(navigateTo);

    render(<ContractDetail detail={draftDetail} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('contract-detail')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('contract-delete-open'));
    await waitFor(() => expect(screen.getByTestId('contract-delete-confirm')).toBeInTheDocument());
    expect(screen.getByTestId('contract-delete-question')).toHaveTextContent('Acme MSA');

    fireEvent.click(screen.getByTestId('contract-delete-confirm'));
    await waitFor(() => {
      expect(deleteContract).toHaveBeenCalledWith('ct-1');
      expect(navigateMock).toHaveBeenCalledWith('/contracts');
    });
  });

  it('stays on the page with the message of the server when the delete is refused', async () => {
    vi.mocked(contractsApi.deleteContract).mockResolvedValue(resp({ error: 'Contract is not a draft', code: 'NOT_A_DRAFT' }, false));
    const { navigateTo } = await import('@/lib/navigation');
    const { showToast } = await import('../shared/Toast');
    render(<ContractDetail detail={draftDetail} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('contract-delete-open'));
    fireEvent.click(await screen.findByTestId('contract-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Contract is not a draft' })));
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('says that the result is not known when no answer came, and reads again', async () => {
    vi.mocked(contractsApi.deleteContract).mockRejectedValue(new TypeError('Failed to fetch'));
    const { navigateTo } = await import('@/lib/navigation');
    const { showToast } = await import('../shared/Toast');
    const onChanged = vi.fn();
    render(<ContractDetail detail={draftDetail} onChanged={onChanged} />);
    fireEvent.click(await screen.findByTestId('contract-delete-open'));
    fireEvent.click(await screen.findByTestId('contract-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(contractsApi.deleteContract).toHaveBeenCalledTimes(1);
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
