import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractWorkspace from './ContractWorkspace';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import * as api from '../../lib/api/contracts';
import { navigateTo } from '@/lib/navigation';

// The page around a contract, with the real editor: which organization it is,
// the way to its signed agreements, delete of a draft, and what a new one needs.
type Perm = { resource: string; action: string };
const state = vi.hoisted(() => ({ permissions: [] as Perm[] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  AuthSessionExpiredError: class AuthSessionExpiredError extends Error {},
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) => selector({ user: { permissions: state.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../catalog/CatalogItemPicker', () => ({ default: () => null }));
vi.mock('./ContractDeliverablesSection', () => ({ default: () => null }));
const agreements = vi.hoisted(() => ({ mounts: 0 }));
vi.mock('../agreements/SignedAgreementsPage', async () => {
  const React = await import('react');
  return { default: ({ lockedContractId }: { lockedContractId?: string }) => {
    React.useEffect(() => { agreements.mounts += 1; }, []);
    return <div data-testid="stub-agreements">{lockedContractId}</div>;
  } };
});
vi.mock('../../lib/api/contractDocuments', async (o) => ({
  ...(await o<typeof import('../../lib/api/contractDocuments')>()), listContractDocuments: vi.fn(),
}));
vi.mock('../../lib/api/contracts', async (o) => ({
  ...(await o<typeof import('../../lib/api/contracts')>()),
  getContract: vi.fn(), getContractEstimate: vi.fn(), createContract: vi.fn(), deleteContract: vi.fn(), updateContract: vi.fn(),
}));
import { listContractDocuments } from '../../lib/api/contractDocuments';

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const contract = (status: string) => ({
  autopayExcluded: false, id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Acme MSA', status,
  billingTiming: 'advance', intervalMonths: 1, startDate: '2026-06-01', endDate: null, nextBillingAt: null,
  autoIssue: false, autoRenew: false, renewalTermMonths: null, renewalNoticeDays: null, currencyCode: 'USD',
  notes: null, terms: null, createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
});
const show = (status: string, organization: unknown = { id: 'org-1', name: 'Acme Corp' }) =>
  vi.mocked(api.getContract).mockResolvedValue(resp({ data: { autopayEnabled: false, contract: contract(status), lines: [], periods: [], organization } }));

beforeEach(() => {
  vi.clearAllMocks();
  agreements.mounts = 0;
  window.location.hash = '';
  useOrgStore.setState({ currentOrgId: null });
  state.permissions = [{ resource: 'contracts', action: 'write' }, { resource: 'organizations', action: 'read' }];
  vi.mocked(api.getContractEstimate).mockResolvedValue(resp({ data: { currencyCode: 'USD', periodTotal: '0.00', lines: [], uncoveredDevices: null, overages: [] } }));
  vi.mocked(listContractDocuments).mockResolvedValue(resp({ data: [{ id: 'd1', templateName: 'MSA', templateVersionNumber: 2, createdAt: '2026-06-01T00:00:00Z' }] }));
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
    resp({ data: String(url).startsWith('/orgs/organizations') ? [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] : [] }));
});

describe('ContractWorkspace names its organization (F1)', () => {
  it.each(['draft', 'active', 'cancelled'])('as a link on a %s contract', async (status) => {
    show(status);
    render(<ContractWorkspace contractId="ct-1" />);
    const link = within(await screen.findByTestId('contract-workspace-org')).getByRole('link', { name: 'Acme Corp' });
    expect(link).toHaveAttribute('href', '/organizations/org-1');
  });

  it('shows no bare id when the answer names none', async () => {
    show('active', null);
    render(<ContractWorkspace contractId="ct-1" />);
    await screen.findByTestId('contract-workspace-title');
    expect(screen.getByTestId('contract-workspace').textContent).not.toContain('org-1');
    expect(screen.getByTestId('contract-workspace-org')).toHaveTextContent(/^Organization$/);
  });
});

describe('ContractWorkspace on a draft', () => {
  it('has the signed agreements that the mark leads to, and keeps what was typed (F3)', async () => {
    show('draft');
    render(<ContractWorkspace contractId="ct-1" />);
    fireEvent.change(await screen.findByTestId('contract-form-name'), { target: { value: 'Typed name' } });
    const mark = await screen.findByTestId('contract-under-agreement-pill');
    const target = document.querySelector(mark.getAttribute('href')!);
    expect(target).not.toBeNull();
    expect(within(target as HTMLElement).getByTestId('stub-agreements')).toHaveTextContent('ct-1');
    await act(async () => { fireEvent.click(mark); });
    expect(screen.getByTestId('contract-form-name')).toHaveValue('Typed name');
    expect(agreements.mounts).toBe(1);
  });

  it('has them while an active contract is edited too', async () => {
    show('active');
    render(<ContractWorkspace contractId="ct-1" />);
    fireEvent.click(await screen.findByTestId('contract-edit-toggle'));
    await screen.findByTestId('contract-editor');
    expect(document.querySelectorAll('#signed-agreements')).toHaveLength(1);
  });

  it('can be deleted: the question names it, then the list (F2)', async () => {
    show('draft');
    vi.mocked(api.deleteContract).mockResolvedValue(resp({ data: { ok: true } }));
    render(<ContractWorkspace contractId="ct-1" />);
    fireEvent.click(await screen.findByTestId('contract-delete-open'));
    expect(await screen.findByTestId('contract-delete-question')).toHaveTextContent('Acme MSA');
    expect(api.deleteContract).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('contract-delete-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/contracts'));
    expect(api.deleteContract).toHaveBeenCalledWith('ct-1');
  });

  it('offers no delete while an active contract is edited', async () => {
    show('active');
    render(<ContractWorkspace contractId="ct-1" />);
    fireEvent.click(await screen.findByTestId('contract-edit-toggle'));
    await screen.findByTestId('contract-editor');
    expect(screen.queryByTestId('contract-delete-open')).toBeNull();
  });
});

describe('ContractWorkspace, a new contract', () => {
  const orgSelect = async () => {
    const select = await screen.findByTestId('contract-form-org');
    await within(select).findByRole('option', { name: 'Globex' });
    return select;
  };

  it('starts with the organization chosen at the top, and can be changed (F14)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2' });
    render(<ContractWorkspace contractId="new" />);
    const select = await orgSelect();
    expect(select).toHaveValue('org-2');
    fireEvent.change(select, { target: { value: 'org-1' } });
    expect(select).toHaveValue('org-1');
    act(() => useOrgStore.setState({ currentOrgId: null }));
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    expect(select).toHaveValue('org-1');
  });

  it('prefers the organization of the link', async () => {
    window.location.hash = '#orgId=org-1';
    useOrgStore.setState({ currentOrgId: 'org-2' });
    render(<ContractWorkspace contractId="new" />);
    expect(await orgSelect()).toHaveValue('org-1');
  });

  it('keeps what was typed when the organization arrives later', async () => {
    render(<ContractWorkspace contractId="new" />);
    const select = await orgSelect();
    fireEvent.change(screen.getByTestId('contract-form-name'), { target: { value: 'Typed' } });
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    expect(select).toHaveValue('org-2');
    expect(screen.getByTestId('contract-form-name')).toHaveValue('Typed');
  });

  it('says that the organizations could not be read, and reads them again', async () => {
    window.location.hash = '#orgId=org-1';
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
      (String(url).startsWith('/orgs/organizations') ? resp({}, 500) : resp({ data: [] })));
    render(<ContractWorkspace contractId="new" />);
    const failed = await screen.findByTestId('contract-form-org-error');
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
      resp({ data: String(url).startsWith('/orgs/organizations') ? [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] : [] }));
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await orgSelect()).toHaveValue('org-1');
    expect(screen.queryByTestId('contract-form-org-error')).toBeNull();
  });

  it.each([['few', 2], ['many', 20]])('shows none chosen, as the hint below Save says, when the link names one that is not among %s', async (_, count) => {
    window.location.hash = '#orgId=org-gone';
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
      resp({ data: String(url).startsWith('/orgs/organizations') ? Array.from({ length: count }, (_row, i) => ({ id: `org-${i}`, name: `Customer ${i}` })) : [] }));
    render(<ContractWorkspace contractId="new" />);
    await waitFor(() => expect(screen.getByTestId('contract-create-missing')).toHaveTextContent('Organization'));
    expect(screen.getByLabelText('Organization')).toHaveTextContent('Select an organization');
    expect(screen.queryByText(/org-gone|Unknown organization/)).toBeNull();
  });

  it('does not ask for an organization while the list is still being read', async () => {
    vi.mocked(fetchWithAuth).mockImplementation((url: string) =>
      (String(url).startsWith('/orgs/organizations') ? new Promise<Response>(() => {}) : Promise.resolve(resp({ data: [] }))));
    render(<ContractWorkspace contractId="new" />);
    expect(await screen.findByTestId('contract-create-missing')).toHaveTextContent('Name');
    expect(screen.getByTestId('contract-create-missing')).not.toHaveTextContent('Organization');
    expect(screen.getByTestId('save-contract-btn')).toBeDisabled();
  });

  it('says what is missing beside "Create contract" (F12)', async () => {
    render(<ContractWorkspace contractId="new" />);
    const select = await orgSelect();
    const missing = () => screen.queryByTestId('contract-create-missing');
    expect(missing()).toHaveTextContent('Organization');
    expect(missing()).toHaveTextContent('Name');
    const button = screen.getByTestId('save-contract-btn');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-describedby', missing()!.id);
    fireEvent.change(select, { target: { value: 'org-1' } });
    expect(missing()).not.toHaveTextContent('Organization');
    fireEvent.change(screen.getByTestId('contract-form-name'), { target: { value: 'MSA' } });
    expect(missing()).toBeNull();
    expect(button).toBeEnabled();
    fireEvent.change(screen.getByTestId('contract-form-end'), { target: { value: '2030-01-01' } });
    fireEvent.click(within(screen.getByTestId('contract-auto-renew-toggle')).getByRole('checkbox'));
    expect(missing()).toHaveTextContent('Renewal term');
    expect(button).toBeDisabled();
  });
});

describe('ContractWorkspace on a narrow screen', () => {
  it('lets the actions go under the name, and wrap among themselves', async () => {
    state.permissions = [{ resource: '*', action: '*' }];
    show('active');
    render(<ContractWorkspace contractId="ct-1" />);
    const actions = await screen.findByTestId('contract-workspace-actions');
    expect(within(actions).getByTestId('contract-send-agreement-open')).toBeVisible();
    fireEvent.click(within(actions).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByTestId('contract-edit-toggle')).toBeInTheDocument();
    expect(actions).toHaveClass('flex-wrap');
    expect(actions).not.toHaveClass('shrink-0');
  });

  it('keeps the way out of an open editor in front', async () => {
    state.permissions = [{ resource: '*', action: '*' }];
    window.location.hash = '#edit=1';
    show('active');
    render(<ContractWorkspace contractId="ct-1" />);
    const actions = await screen.findByTestId('contract-workspace-actions');
    await waitFor(() => expect(within(actions).getByTestId('contract-edit-toggle')).toHaveTextContent('Done editing'));
  });
});
