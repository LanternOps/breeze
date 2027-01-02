import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractWorkspace from './ContractWorkspace';

// The real list of agreements in the contract page: after sending or recording
// from the header it must show what became of it.
type Perm = { resource: string; action: string };
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })),
  registerOrgIdProvider: vi.fn(),
  AuthSessionExpiredError: class AuthSessionExpiredError extends Error {},
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../catalog/CatalogItemPicker', () => ({ default: () => null }));
vi.mock('./ContractDeliverablesSection', () => ({ default: () => null }));
vi.mock('../agreements/RecordSignedAgreementDialog', () => ({
  default: (p: { open: boolean; onRecorded: () => void }) => (p.open ? <button type="button" data-testid="stub-recorded" onClick={p.onRecorded} /> : null),
}));
vi.mock('../agreements/SendAgreementDialog', () => ({
  default: (p: { open: boolean; onSent: () => void }) => (p.open ? <button type="button" data-testid="stub-sent" onClick={() => p.onSent()} /> : null),
}));
const { scrolledTo } = vi.hoisted(() => ({ scrolledTo: vi.fn() }));
vi.mock('../../lib/scrollWithin', async (o) => ({
  ...(await o<typeof import('../../lib/scrollWithin')>()), scrollWithinNearest: scrolledTo,
}));
const api = vi.hoisted(() => ({ listAgreementRequests: vi.fn(), listContractDocuments: vi.fn(), getContract: vi.fn(), getContractEstimate: vi.fn() }));
vi.mock('../../lib/api/agreementRequests', async (o) => ({
  ...(await o<typeof import('../../lib/api/agreementRequests')>()), listAgreementRequests: api.listAgreementRequests,
}));
vi.mock('../../lib/api/contractDocuments', async (o) => ({
  ...(await o<typeof import('../../lib/api/contractDocuments')>()), listContractDocuments: api.listContractDocuments,
}));
vi.mock('../../lib/api/contracts', async (o) => ({
  ...(await o<typeof import('../../lib/api/contracts')>()), getContract: api.getContract, getContractEstimate: api.getContractEstimate,
}));

const resp = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;
const show = (status: string) => api.getContract.mockResolvedValue(resp({ data: {
  autopayEnabled: false, lines: [], periods: [], organization: { id: 'org-1', name: 'Acme Corp' },
  contract: {
    autopayExcluded: false, id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Acme MSA', status,
    billingTiming: 'advance', intervalMonths: 1, startDate: '2026-06-01', endDate: null, nextBillingAt: null,
    autoIssue: false, autoRenew: false, renewalTermMonths: null, renewalNoticeDays: null, currencyCode: 'USD',
    notes: null, terms: null, createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
} }));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  api.listContractDocuments.mockResolvedValue(resp({ data: [{
    id: 'd1', orgId: 'org-1', contractId: 'ct-1', templateId: 't1', templateVersionId: 'v1', templateName: 'MSA', templateVersionNumber: 3,
    source: 'agreement', quoteId: null, quoteNumber: null, signerName: 'Dana Buyer', signedAt: '2026-10-01T00:00:00Z', createdAt: '2026-10-01T00:00:00Z',
  }] }));
  api.getContractEstimate.mockResolvedValue(resp({ data: { currencyCode: 'USD', periodTotal: '0.00', lines: [], uncoveredDevices: null, overages: [] } }));
  api.listAgreementRequests.mockResolvedValue(resp({ data: [{
    id: 'r1', orgId: 'org-1', status: 'sent', templateId: 't1', templateVersionId: 'v1', contractId: 'ct-1', label: null, coverMessage: null,
    variableValues: {}, expiresAt: null, sentAt: '2026-11-01T00:00:00Z', firstViewedAt: null, signedAt: null, declinedAt: null, voidedAt: null,
    expiredAt: null, declineReason: null, voidReason: null, reminderCount: 0, createdAt: '2026-11-01T00:00:00Z',
    templateName: 'MSA', templateVersionNumber: 3, signedAgreementId: null, recipients: ['a@acme.test'],
  }] }));
});

describe.each(['active', 'draft'])('agreements in the page of a %s contract', (status) => {
  it('open on "Awaiting signature" with the request after sending, and on "Signed" after recording', async () => {
    show(status);
    render(<ContractWorkspace contractId="ct-1" />);
    expect(await screen.findByTestId('agreements-status-signed')).toHaveAttribute('aria-pressed', 'true');
    expect(api.listAgreementRequests).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('contract-send-agreement-open'));
    fireEvent.click(await screen.findByTestId('stub-sent'));
    expect((await screen.findAllByTestId('agreement-request-row'))[0]).toHaveTextContent('MSA');
    expect(screen.getByTestId('agreements-status-pending')).toHaveAttribute('aria-pressed', 'true');
    expect(api.listAgreementRequests).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending', contractId: 'ct-1' }));

    // Something else on the page writes the hash: the view that was chosen stays.
    const chosen = (view: string) => expect(screen.getByTestId(`agreements-status-${view}`)).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('agreements-status-closed'));
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    chosen('closed');
    // "Under agreement" names a signed one, so it leads to "Signed".
    const mark = await screen.findByTestId('contract-under-agreement-pill');
    fireEvent.click(mark);
    await waitFor(() => chosen('signed'));
    // Again, now that the address already ends in it, also after sending another one.
    fireEvent.click(screen.getByTestId('contract-send-agreement-open'));
    fireEvent.click(await screen.findByTestId('stub-sent'));
    await waitFor(() => chosen('pending'));
    fireEvent.click(await screen.findByTestId('contract-under-agreement-pill'));
    await waitFor(() => chosen('signed'));

    fireEvent.click(screen.getByTestId('agreements-status-pending'));
    // Beside the one button in front, the others stand in the header's menu.
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(await screen.findByTestId('contract-record-signed-open'));
    fireEvent.click(await screen.findByTestId('stub-recorded'));
    await waitFor(() => expect(screen.getByTestId('agreements-status-signed')).toHaveAttribute('aria-pressed', 'true'));
  });
});

it('the editor of an active contract stays open when the list behind "Under agreement" is sorted', async () => {
  show('active');
  window.location.hash = '#edit=1';
  render(<ContractWorkspace contractId="ct-1" />);
  await screen.findByTestId('contract-editor');
  fireEvent.click(await screen.findByTestId('contract-under-agreement-pill'));
  await waitFor(() => expect(window.location.hash).toBe('#signed-agreements'));
  fireEvent.click(await screen.findByRole('button', { name: /^Sort by Signer/ }));
  expect(window.location.hash).toBe('#signed-agreements&agreements.sort=signer.asc');
  act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
  expect(screen.getByTestId('contract-editor')).toBeInTheDocument();
});

it('shows a request that was just sent, whatever was searched for among the signed ones', async () => {
  show('active');
  window.location.hash = '#agreements.q=nothing-like-it';
  render(<ContractWorkspace contractId="ct-1" />);
  await screen.findByTestId('contract-documents-state-no-match');
  fireEvent.click(screen.getByTestId('contract-send-agreement-open'));
  fireEvent.click(await screen.findByTestId('stub-sent'));
  expect((await screen.findAllByTestId('agreement-request-row'))[0]).toHaveTextContent('MSA');
  expect(window.location.hash).not.toContain('agreements.q');
});

it('leaves the signed view for another one, also while the address ends in its anchor and holds a search', async () => {
  show('active');
  window.location.hash = '#signed-agreements&agreements.q=msa';
  render(<ContractWorkspace contractId="ct-1" />);
  await screen.findAllByTestId('contract-document-row');
  fireEvent.click(screen.getByTestId('agreements-status-pending'));
  expect((await screen.findAllByTestId('agreement-request-row'))[0]).toHaveTextContent('MSA');
  expect(screen.getByTestId('agreements-status-pending')).toHaveAttribute('aria-pressed', 'true');
});

// The browser looks for the section once, while the page still reads the contract.
describe.each(['active', 'draft'])('the address of a %s contract', (status) => {
  it.each(['#signed-agreements', '#signed-agreements&agreements.sort=signer.asc'])('%s leads to the section once it is drawn, and only then', async (hash) => {
    show(status);
    window.location.hash = hash;
    render(<ContractWorkspace contractId="ct-1" />);
    expect(scrolledTo).not.toHaveBeenCalled();
    const section = await screen.findByTestId('contract-documents-section');
    await waitFor(() => expect(scrolledTo).toHaveBeenCalledWith(section, { block: 'start' }));
    expect(section).toHaveFocus();
    // The page reads the contract again after a recording: nobody is moved by that.
    fireEvent.click(screen.getByTestId('contract-send-agreement-open'));
    fireEvent.click(await screen.findByTestId('stub-sent'));
    await waitFor(() => expect(api.getContract).toHaveBeenCalledTimes(2));
    expect(scrolledTo).toHaveBeenCalledTimes(1);
  });

  it('without the anchor stays at the top', async () => {
    show(status);
    render(<ContractWorkspace contractId="ct-1" />);
    await screen.findByTestId('contract-documents-section');
    expect(scrolledTo).not.toHaveBeenCalled();
  });
});

it('keeps "From quote" when the agreements are read again and the answer is not JSON', async () => {
  show('active');
  api.listContractDocuments.mockResolvedValue(resp({ data: [{
    id: 'd1', orgId: 'org-1', contractId: 'ct-1', templateId: 't1', templateVersionId: 'v1', templateName: 'MSA', templateVersionNumber: 3,
    sourceKind: 'quote', quoteId: 'q-7', quoteNumber: 'Q-7', signerName: 'Dana Buyer', signedAt: '2026-10-01T00:00:00Z', createdAt: '2026-10-01T00:00:00Z',
  }] }));
  render(<ContractWorkspace contractId="ct-1" />);
  await screen.findByTestId('contract-from-quote-pill');
  const unreadable = vi.fn().mockRejectedValue(new SyntaxError('Unexpected token <'));
  api.listContractDocuments.mockResolvedValue({ ok: true, status: 200, json: unreadable });
  fireEvent.click(screen.getByTestId('contract-send-agreement-open'));
  fireEvent.click(await screen.findByTestId('stub-sent'));
  await waitFor(() => expect(unreadable).toHaveBeenCalled());
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId('contract-from-quote-pill')).toBeInTheDocument();
});
