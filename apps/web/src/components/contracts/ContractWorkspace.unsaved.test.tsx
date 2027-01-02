import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractWorkspace from './ContractWorkspace';
import * as api from '../../lib/api/contracts';
import type { ContractDetail } from '../../lib/api/contracts';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { asksBeforeLeaving } from '../settings/unsavedFormsFixture';

// What is typed on a contract and not saved is asked about before it goes.
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: vi.fn() }) }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../catalog/CatalogItemPicker', () => ({ default: () => null }));
vi.mock('./ContractAgreementsSection', () => ({ default: () => null }));
vi.mock('./ContractDeliverablesSection', () => ({ default: () => null }));
vi.mock('./ContractDetail', () => ({ default: () => <div data-testid="read-view" /> }));
vi.mock('../../lib/api/contractDocuments', async (importOriginal) => ({
  ...await importOriginal<object>(), listContractDocuments: vi.fn().mockResolvedValue({ ok: false }),
}));
vi.mock('../../lib/api/catalog', () => ({
  listCatalog: vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) }),
}));
vi.mock('../../lib/api/contracts', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getContract: vi.fn(), createContract: vi.fn(), updateContract: vi.fn(), addContractLine: vi.fn(), updateContractLine: vi.fn(),
  contractTransition: vi.fn(), deleteContract: vi.fn(), getContractEstimate: vi.fn(),
}));

const resp = (payload: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => payload }) as Response;
const held = () => {
  let settle!: (r: Response) => void;
  return { promise: new Promise<Response>((r) => { settle = r; }), settle: (r: Response) => act(async () => { settle(r); }) };
};
let stored: ContractDetail;
const contractWith = (change: object): ContractDetail => ({
  autopayEnabled: false,
  contract: {
    id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Managed IT', status: 'draft', billingTiming: 'advance', intervalMonths: 1,
    startDate: '2026-06-01', endDate: null, nextBillingAt: null, autoIssue: false, autoRenew: false, autopayExcluded: false,
    renewalTermMonths: null, renewalNoticeDays: null, currencyCode: 'USD', notes: null, terms: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...change,
  },
  lines: [{
    id: 'cl-1', contractId: 'ct-1', orgId: 'org-1', lineType: 'flat', description: 'Managed services', catalogItemId: null,
    unitPrice: '500.00', manualQuantity: null, includedQuantity: null, overageMode: null, overageUnitPrice: null,
    siteId: null, siteName: null, site: null, deviceRoles: null, deviceGroupId: null, deviceGroupName: null, deviceGroup: null,
    taxable: false, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z',
  }],
  periods: [],
}) as ContractDetail;

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  stored = contractWith({});
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => resp({
    data: String(url).startsWith('/orgs/organizations') ? [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Beta' }] : [],
  }));
  vi.mocked(api.getContract).mockImplementation(async () => resp({ data: stored }));
  vi.mocked(api.getContractEstimate).mockResolvedValue(resp({ data: { currencyCode: 'USD', periodTotal: '500.00', lines: [], uncoveredDevices: null, overages: [] } }));
  vi.mocked(api.updateContract).mockImplementation(async (_id, patch) => { stored = contractWith({ ...stored.contract, ...(patch as object) }); return resp({ data: {} }); });
  for (const call of [api.addContractLine, api.updateContractLine, api.contractTransition, api.deleteContract]) vi.mocked(call).mockResolvedValue(resp({ data: { ok: true } }));
});

const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const press = (id: string) => fireEvent.click(screen.getByTestId(id));
const question = () => screen.queryByTestId('settings-discard-dialog');

describe('a new contract', () => {
  const open = async () => {
    render(<ContractWorkspace contractId="new" />);
    await screen.findByRole('option', { name: 'Beta' });
  };

  it('asks before the page is left, once something was typed, and names the contract', async () => {
    await open();
    expect(asksBeforeLeaving()).toBe(false);
    type('contract-form-name', 'Backup');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith('This contract has an edit that is not saved. Leave this page and discard it?');
    confirm.mockRestore();
    type('contract-form-name', '');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it.each([
    ['contract-form-notes', 'Call first'], ['contract-form-terms', 'Net 30'], ['contract-form-start', '2026-01-01'],
    ['contract-form-end', '2030-01-01'], ['contract-form-timing', 'arrears'], ['contract-form-interval', '12'], ['contract-form-org', 'org-2'],
  ])('%s alone is asked about too', async (id, value) => {
    await open();
    type(id, value);
    expect(asksBeforeLeaving()).toBe(true);
  });

  it('created: goes to the contract without a question; refused: still asks', async () => {
    await open();
    let askedOnTheWay: boolean | null = null;
    vi.mocked(navigateTo).mockImplementation(async () => { askedOnTheWay = asksBeforeLeaving(); return 'spa' as never; });
    vi.mocked(api.createContract).mockResolvedValueOnce(resp({ error: 'no' }, 500)).mockResolvedValueOnce(resp({ data: { id: 'ct-9' } }));
    type('contract-form-org', 'org-1');
    type('contract-form-name', 'Backup');
    press('save-contract-btn');
    await waitFor(() => expect(screen.getByTestId('save-contract-btn')).toBeEnabled());
    expect(asksBeforeLeaving()).toBe(true);
    press('save-contract-btn');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/contracts/ct-9'));
    expect(askedOnTheWay).toBe(false);
  });

  it('takes no more text while it is being created, because the page is left with the answer', async () => {
    await open();
    const { promise, settle } = held();
    vi.mocked(api.createContract).mockReturnValue(promise);
    type('contract-form-org', 'org-1');
    type('contract-form-name', 'Backup');
    expect(screen.getByTestId('contract-header-form')).not.toHaveAttribute('inert');
    press('save-contract-btn');
    expect(screen.getByTestId('contract-header-form')).toHaveAttribute('inert');
    await settle(resp({ error: 'no' }, 500));
    expect(screen.getByTestId('contract-header-form')).not.toHaveAttribute('inert');
  });
});

describe('a contract that exists', () => {
  const open = async (change: object = {}) => {
    stored = contractWith(change);
    const page = render(<ContractWorkspace contractId="ct-1" />);
    await screen.findByTestId('contract-editor');
    await act(async () => {});
    return page;
  };

  it('a half-typed new line asks, and no more once it was added', async () => {
    await open();
    expect(asksBeforeLeaving()).toBe(false);
    type('contract-line-type', 'manual');
    expect(asksBeforeLeaving()).toBe(false);
    type('contract-line-desc', 'Backup');
    expect(asksBeforeLeaving()).toBe(true);
    press('add-line-btn');
    await waitFor(() => expect(screen.getByTestId('contract-line-desc')).toHaveValue(''));
    expect(asksBeforeLeaving()).toBe(false);
  });

  it.each([['contract-line-price', '12'], ['contract-line-qty', '3']])('so does %s of a new line', async (id, value) => {
    await open();
    type('contract-line-type', 'manual');
    type(id, value);
    expect(asksBeforeLeaving()).toBe(true);
  });

  it('a changed line asks, not one that was only opened or was saved', async () => {
    await open();
    press('line-edit-0');
    expect(asksBeforeLeaving()).toBe(false);
    type('line-edit-desc-0', 'Managed services and backup');
    expect(asksBeforeLeaving()).toBe(true);
    press('line-edit-save-0');
    await waitFor(() => expect(screen.queryByTestId('line-edit-desc-0')).toBeNull());
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('a field that saves itself asks only while it holds what was not saved', async () => {
    await open();
    type('contract-form-name', 'Managed IT plus');
    expect(asksBeforeLeaving()).toBe(true);
    // Saved, though the contract could not be read again.
    vi.mocked(api.getContract).mockResolvedValue(resp({}, 500));
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    await waitFor(() => expect(api.updateContract).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('a field whose value was refused, or that was never sent, asks', async () => {
    await open();
    vi.mocked(api.updateContract).mockResolvedValue(resp({ error: 'no' }, 500));
    type('contract-form-notes', 'Call first');
    fireEvent.blur(screen.getByTestId('contract-form-notes'));
    await waitFor(() => expect(api.updateContract).toHaveBeenCalled());
    await act(async () => {});
    expect(asksBeforeLeaving()).toBe(true);
  });

  it('spaces at the end, which are not saved, are no edit', async () => {
    await open({ notes: 'Call first' });
    type('contract-form-notes', 'Call first  ');
    fireEvent.blur(screen.getByTestId('contract-form-notes'));
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('Activate asks before it drops a half-typed line; Cancel keeps both', async () => {
    await open();
    type('contract-line-desc', 'Backup');
    press('activate-contract-btn');
    expect(question()).toHaveTextContent('Activate');
    expect(api.contractTransition).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(question()).toBeNull());
    expect(screen.getByTestId('contract-line-desc')).toHaveValue('Backup');
    press('activate-contract-btn');
    press('settings-discard-confirm');
    await waitFor(() => expect(api.contractTransition).toHaveBeenCalledWith('ct-1', 'activate'));
  });

  it('Activate waits for a field that is being saved; refused, it asks first', async () => {
    await open();
    const { promise, settle } = held();
    vi.mocked(api.updateContract).mockReturnValue(promise);
    type('contract-form-notes', 'Call first');
    fireEvent.blur(screen.getByTestId('contract-form-notes'));
    press('activate-contract-btn');
    expect(api.contractTransition).not.toHaveBeenCalled();
    expect(question()).toBeNull();
    await settle(resp({ error: 'no' }, 500));
    expect(question()).toBeInTheDocument();
    expect(api.contractTransition).not.toHaveBeenCalled();
    expect(screen.getByTestId('contract-form-notes')).toHaveValue('Call first');
  });

  it('Activate goes on by itself once the field was saved', async () => {
    await open();
    const { promise, settle } = held();
    vi.mocked(api.updateContract).mockReturnValue(promise);
    type('contract-form-notes', 'Call first');
    fireEvent.blur(screen.getByTestId('contract-form-notes'));
    press('activate-contract-btn');
    await settle(resp({ data: {} }));
    expect(question()).toBeNull();
    await waitFor(() => expect(api.contractTransition).toHaveBeenCalledTimes(1));
  });

  it('a field that is changed again while it is saved is sent again, and keeps the newer text', async () => {
    await open();
    const { promise, settle } = held();
    vi.mocked(api.updateContract).mockReturnValueOnce(promise);
    type('contract-form-name', 'Second');
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    type('contract-form-name', 'Third');
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    expect(api.updateContract).toHaveBeenCalledTimes(1);
    stored = contractWith({ name: 'Second' });
    await settle(resp({ data: {} }));
    await waitFor(() => expect(api.updateContract).toHaveBeenLastCalledWith('ct-1', { name: 'Third' }));
    await act(async () => {});
    expect(screen.getByTestId('contract-form-name')).toHaveValue('Third');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('a field that is only visited while it is saved is not sent again, also when it is refused', async () => {
    await open();
    const { promise, settle } = held();
    vi.mocked(api.updateContract).mockReturnValueOnce(promise);
    type('contract-form-name', 'Second');
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    await settle(resp({ error: 'no' }, 500));
    await act(async () => {});
    expect(api.updateContract).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('contract-form-name')).toHaveValue('Second');
    expect(asksBeforeLeaving()).toBe(true);
  });

  it('a field that is put back after its save, before the contract is read again, is sent', async () => {
    await open();
    vi.mocked(api.getContract).mockResolvedValue(resp({}, 500));
    type('contract-form-name', 'Second');
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    await waitFor(() => expect(api.updateContract).toHaveBeenCalledTimes(1));
    await act(async () => {});
    type('contract-form-name', 'Managed IT');
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    await waitFor(() => expect(api.updateContract).toHaveBeenLastCalledWith('ct-1', { name: 'Managed IT' }));
  });

  it('the hidden quantity of an allowance that was taken out is no text of the line', async () => {
    await open();
    type('contract-line-type', 'per_device');
    press('contract-line-allowance-toggle');
    type('contract-line-included-qty', '5');
    expect(asksBeforeLeaving()).toBe(true);
    press('contract-line-allowance-toggle');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('the same number of months written another way is no edit', async () => {
    await open({ intervalMonths: 6 });
    type('contract-form-interval-custom', '06');
    fireEvent.blur(screen.getByTestId('contract-form-interval-custom'));
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('a line takes no more text while it is sent, because its form is emptied with the answer', async () => {
    await open();
    const { promise, settle } = held();
    vi.mocked(api.addContractLine).mockReturnValue(promise);
    type('contract-line-desc', 'Backup');
    press('add-line-btn');
    expect(screen.getByTestId('contract-add-line')).toHaveAttribute('inert');
    await settle(resp({ error: 'no' }, 500));
    expect(screen.getByTestId('contract-add-line')).not.toHaveAttribute('inert');
    expect(asksBeforeLeaving()).toBe(true);
  });

  describe('Activate decides with what was saved', () => {
    const sibling = (overlapsCadence: boolean) => [{
      id: 'ct-2', name: 'Hand-built MSA', status: 'active', intervalMonths: 12, currencyCode: 'USD', recurringTotal: '10.00',
      deliverableCount: 0, signedAgreementCount: 0, overlapsCadence,
    }];
    const serve = (change: object, overlaps: boolean) => { stored = { ...contractWith(change), relatedContracts: sibling(overlaps) } as ContractDetail; };
    const overlap = () => screen.queryByTestId('contract-activate-overlap-confirm');

    it.each([
      ['the interval', { intervalMonths: 12 }, () => type('contract-form-interval', '12')],
      ['the start', { startDate: '2026-07-01' }, () => { type('contract-form-start', '2026-07-01'); fireEvent.blur(screen.getByTestId('contract-form-start')); }],
      ['the end', { endDate: '2027-07-01' }, () => { type('contract-form-end', '2027-07-01'); fireEvent.blur(screen.getByTestId('contract-form-end')); }],
    ])('%s is saved and now overlaps: asks about billing twice', async (_name, change, edit) => {
      await open();
      const { promise, settle } = held();
      vi.mocked(api.updateContract).mockReturnValue(promise);
      const reads: ReturnType<typeof held>[] = [];
      vi.mocked(api.getContract).mockImplementation(() => { const read = held(); reads.push(read); return read.promise; });
      edit();
      press('activate-contract-btn');
      serve(change, true);
      await settle(resp({ data: {} }));
      expect(api.contractTransition).not.toHaveBeenCalled();
      expect(overlap()).toBeNull();
      for (const read of reads) await read.settle(resp({ data: stored }));
      await waitFor(() => expect(overlap()).toHaveTextContent('Hand-built MSA'));
      expect(api.contractTransition).not.toHaveBeenCalled();
      press('contract-activate-overlap-confirm-btn');
      await waitFor(() => expect(api.contractTransition).toHaveBeenCalledTimes(1));
    });

    it('the contract cannot be read after that save: it is not activated, and the page says so; the next press reads again', async () => {
      await open();
      vi.mocked(api.getContract).mockResolvedValue(resp({}, 500));
      type('contract-form-interval', '12');
      press('activate-contract-btn');
      expect(await screen.findByTestId('contract-activate-unread')).toHaveTextContent('was not activated');
      expect(api.contractTransition).not.toHaveBeenCalled();
      serve({ intervalMonths: 12 }, false);
      vi.mocked(api.getContract).mockImplementation(async () => resp({ data: stored }));
      press('activate-contract-btn');
      await waitFor(() => expect(api.contractTransition).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('contract-activate-unread')).toBeNull();
    });

    it('once active it cannot be activated again before the contract was read', async () => {
      await open();
      const { promise, settle } = held();
      vi.mocked(api.getContract).mockReturnValue(promise);
      press('activate-contract-btn');
      await waitFor(() => expect(api.contractTransition).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(screen.getByTestId('activate-contract-btn')).toBeDisabled();
      stored = contractWith({ status: 'active' });
      await settle(resp({ data: stored }));
      expect(await screen.findByTestId('read-view')).toBeInTheDocument();
      expect(api.contractTransition).toHaveBeenCalledTimes(1);
    });

    it('active, but it cannot be read: says so and offers to read again', async () => {
      await open();
      vi.mocked(api.getContract).mockResolvedValue(resp({}, 500));
      press('activate-contract-btn');
      expect(await screen.findByTestId('contract-active-unread')).toHaveTextContent('This contract is active');
      expect(screen.getByTestId('activate-contract-btn')).toBeDisabled();
      expect(screen.queryByTestId('contract-delete-open')).toBeNull();
      press('contract-active-unread-retry');
      await act(async () => {});
      expect(screen.getByTestId('contract-active-unread')).toBeInTheDocument();
      stored = contractWith({ status: 'active' });
      vi.mocked(api.getContract).mockImplementation(async () => resp({ data: stored }));
      press('contract-active-unread-retry');
      expect(await screen.findByTestId('read-view')).toBeInTheDocument();
      expect(api.contractTransition).toHaveBeenCalledTimes(1);
    });

    it('a refused activation can be tried again', async () => {
      await open();
      vi.mocked(api.contractTransition).mockResolvedValueOnce(resp({ error: 'no' }, 500));
      press('activate-contract-btn');
      await waitFor(() => expect(api.contractTransition).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByTestId('activate-contract-btn')).toBeEnabled());
      expect(screen.queryByTestId('contract-active-unread')).toBeNull();
    });
  });

  it.each([
    ['contract-form-name', { name: 'Second' }, 'Second', 'Third', 'Managed IT'],
    ['contract-form-start', { startDate: '2026-07-01' }, '2026-07-01', '2026-08-01', '2026-06-01'],
    ['contract-form-end', { endDate: '2027-07-01' }, '2027-07-01', '2027-08-01', ''],
    ['contract-form-notes', { notes: 'Second' }, 'Second', 'Third', ''],
    ['contract-form-terms', { terms: 'Second' }, 'Second', 'Third', ''],
    ['contract-form-interval-custom', { intervalMonths: 7 }, '7', '9', '6'],
  ])('%s: what was refused stays as typed when the read of the value before it arrives late', async (id, change, second, third, first) => {
    await open({ intervalMonths: 6 });
    expect(screen.getByTestId(id)).toHaveValue(id.endsWith('custom') ? Number(first) : first);
    const read = held();
    vi.mocked(api.getContract).mockReturnValue(read.promise);
    type(id, second);
    fireEvent.blur(screen.getByTestId(id));
    await waitFor(() => expect(api.updateContract).toHaveBeenCalledTimes(1));
    await act(async () => {});
    vi.mocked(api.updateContract).mockResolvedValue(resp({ error: 'no' }, 500));
    type(id, third);
    fireEvent.blur(screen.getByTestId(id));
    await waitFor(() => expect(api.updateContract).toHaveBeenCalledTimes(2));
    await act(async () => {});
    await read.settle(resp({ data: contractWith({ intervalMonths: 6, ...change }) }));
    expect(screen.getByTestId(id)).toHaveValue(id.endsWith('custom') ? Number(third) : third);
    expect(asksBeforeLeaving()).toBe(true);
    // Taken back by hand: nobody's text any more.
    type(id, second);
    fireEvent.blur(screen.getByTestId(id));
    expect(asksBeforeLeaving()).toBe(false);
    expect(api.updateContract).toHaveBeenCalledTimes(2);
  });

  it('a name that was emptied, which is not sent, is not filled in again by a late read', async () => {
    await open();
    const read = held();
    vi.mocked(api.getContract).mockReturnValue(read.promise);
    type('contract-form-name', 'Second');
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    await act(async () => {});
    type('contract-form-name', '');
    fireEvent.blur(screen.getByTestId('contract-form-name'));
    await read.settle(resp({ data: contractWith({ name: 'Second' }) }));
    expect(screen.getByTestId('contract-form-name')).toHaveValue('');
  });

  it.each([
    ['contract-form-name', 'Second'], ['contract-form-start', '2026-07-01'], ['contract-form-end', '2031-07-01'],
    ['contract-form-notes', 'Second'], ['contract-form-terms', 'Second'], ['contract-form-interval-custom', '7'],
    ['contract-renewal-term', '24'], ['contract-renewal-notice-days', '60'],
  ])('%s loses the color of an unsaved field with its save, also when the contract cannot be read', async (id, value) => {
    await open({ intervalMonths: 6, endDate: '2030-01-01', autoRenew: true, renewalTermMonths: 12, renewalNoticeDays: 30 });
    vi.mocked(api.getContract).mockResolvedValue(resp({}, 500));
    type(id, value);
    expect(screen.getByTestId(id).className).toContain('border-warning-strong');
    fireEvent.blur(screen.getByTestId(id));
    await waitFor(() => expect(api.updateContract).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.getByTestId(id).className).not.toContain('border-warning-strong');
  });

  describe('the first term of auto-renew', () => {
    const box = () => screen.getByTestId('contract-auto-renew-toggle').querySelector('input')!;
    const typeTerm = (value: string) => { type('contract-renewal-term', value); fireEvent.blur(screen.getByTestId('contract-renewal-term')); };
    const refuse = () => vi.mocked(api.updateContract).mockResolvedValue(resp({ error: 'The term is too long.' }, 400));
    const reason = () => screen.queryByTestId('contract-renewal-term-error');

    it('refused: the box and the term stay, with the reason at the field; saved: the reason goes', async () => {
      await open({ endDate: '2030-01-01' });
      fireEvent.click(box());
      refuse();
      typeTerm('24');
      await waitFor(() => expect(reason()).toHaveTextContent('The term is too long.'));
      expect(box()).toBeChecked();
      expect(screen.getByTestId('contract-renewal-term')).toHaveValue(24);
      expect(screen.getByTestId('contract-renewal-term')).toHaveAccessibleDescription('The term is too long.');
      expect(asksBeforeLeaving()).toBe(true);
      vi.mocked(api.updateContract).mockImplementation(async (_id, patch) => { stored = contractWith({ ...stored.contract, ...(patch as object) }); return resp({ data: {} }); });
      typeTerm('12');
      expect(reason()).toBeNull();
      await waitFor(() => expect(api.updateContract).toHaveBeenLastCalledWith('ct-1', { autoRenew: true, renewalTermMonths: 12 }));
      await act(async () => {});
      expect(reason()).toBeNull();
      expect(asksBeforeLeaving()).toBe(false);
    });

    it('a term outside the range says so at the field and counts as typed', async () => {
      await open({ endDate: '2030-01-01' });
      fireEvent.click(box());
      typeTerm('500');
      expect(reason()).toHaveTextContent('between 1 and 120');
      expect(api.updateContract).not.toHaveBeenCalled();
      expect(asksBeforeLeaving()).toBe(true);
    });

    it('ticked again with a term and refused: both stay; unticked, nothing is left to lose', async () => {
      await open({ endDate: '2030-01-01', renewalTermMonths: 12 });
      refuse();
      fireEvent.click(box());
      await waitFor(() => expect(reason()).toHaveTextContent('The term is too long.'));
      expect(box()).toBeChecked();
      await waitFor(() => expect(asksBeforeLeaving()).toBe(true));
      vi.mocked(api.updateContract).mockResolvedValue(resp({ data: {} }));
      fireEvent.click(box());
      await act(async () => {});
      expect(asksBeforeLeaving()).toBe(false);
    });

    it('a date field that is empty while another end date is typed does not take them away', async () => {
      await open({ endDate: '2030-01-01' });
      fireEvent.click(box());
      refuse();
      typeTerm('24');
      await waitFor(() => expect(reason()).not.toBeNull());
      type('contract-form-end', '');
      type('contract-form-end', '2031-01-01');
      expect(box()).toBeChecked();
      expect(screen.getByTestId('contract-renewal-term')).toHaveValue(24);
      expect(asksBeforeLeaving()).toBe(true);
    });

    it.each([
      ['contract-renewal-term', 'renewalTermMonths', 24, 36], ['contract-renewal-notice-days', 'renewalNoticeDays', 60, 90],
    ])('%s: refused, it stays as typed when the read of the value before it arrives late', async (id, field, second, third) => {
      const renewing = { endDate: '2030-01-01', autoRenew: true, renewalTermMonths: 12, renewalNoticeDays: 30 };
      await open(renewing);
      const read = held();
      vi.mocked(api.getContract).mockReturnValue(read.promise);
      type(id, String(second));
      fireEvent.blur(screen.getByTestId(id));
      await act(async () => {});
      refuse();
      type(id, String(third));
      fireEvent.blur(screen.getByTestId(id));
      await act(async () => {});
      await read.settle(resp({ data: contractWith({ ...renewing, [field]: second }) }));
      expect(screen.getByTestId(id)).toHaveValue(third);
      expect(asksBeforeLeaving()).toBe(true);
    });

    it('a late read of the box being off does not take the refused term away', async () => {
      const renewing = { endDate: '2030-01-01', autoRenew: true, renewalTermMonths: 12 };
      await open(renewing);
      const read = held();
      vi.mocked(api.getContract).mockReturnValue(read.promise);
      fireEvent.click(box());
      await act(async () => {});
      refuse();
      fireEvent.click(box());
      await waitFor(() => expect(reason()).not.toBeNull());
      await read.settle(resp({ data: contractWith({ ...renewing, autoRenew: false }) }));
      expect(box()).toBeChecked();
      expect(asksBeforeLeaving()).toBe(true);
    });

    it('a refused end date leaves the box and the refused term alone', async () => {
      await open({ endDate: '2030-01-01' });
      fireEvent.click(box());
      refuse();
      typeTerm('24');
      await waitFor(() => expect(api.updateContract).toHaveBeenCalledTimes(1));
      type('contract-form-end', '2031-01-01');
      fireEvent.blur(screen.getByTestId('contract-form-end'));
      await waitFor(() => expect(api.updateContract).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(box()).toBeChecked();
      expect(screen.getByTestId('contract-renewal-term')).toHaveValue(24);
    });

    it('Done editing asks and keeps the refused term', async () => {
      window.location.hash = '#edit=1';
      await open({ status: 'active', endDate: '2030-01-01' });
      fireEvent.click(box());
      refuse();
      typeTerm('24');
      press('contract-edit-toggle');
      await waitFor(() => expect(question()).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(box()).toBeChecked();
      expect(screen.getByTestId('contract-renewal-term')).toHaveValue(24);
    });
  });

  it('Activate without half-typed text asks nothing', async () => {
    await open();
    press('activate-contract-btn');
    expect(question()).toBeNull();
    await waitFor(() => expect(api.contractTransition).toHaveBeenCalledTimes(1));
  });

  it('a deleted draft is left without a question', async () => {
    await open();
    type('contract-line-desc', 'Backup');
    let askedOnTheWay: boolean | null = null;
    vi.mocked(navigateTo).mockImplementation(async () => { askedOnTheWay = asksBeforeLeaving(); return 'spa' as never; });
    press('contract-delete-open');
    press('contract-delete-confirm');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/contracts'));
    expect(askedOnTheWay).toBe(false);
  });

  describe('active, with the editor open', () => {
    it('Done editing asks before it drops a half-typed line', async () => {
      window.location.hash = '#edit=1';
      await open({ status: 'active' });
      type('contract-line-desc', 'Backup');
      press('contract-edit-toggle');
      expect(question()).toBeInTheDocument();
      expect(screen.getByTestId('contract-line-desc')).toHaveValue('Backup');
      press('settings-discard-confirm');
      expect(await screen.findByTestId('read-view')).toBeInTheDocument();
      expect(window.location.hash).not.toContain('edit');
      expect(asksBeforeLeaving()).toBe(false);
    });

    it('without typed text it closes at once; leaving the page with it asks', async () => {
      window.location.hash = '#edit=1';
      await open({ status: 'active' });
      press('contract-edit-toggle');
      expect(question()).toBeNull();
      await act(async () => { window.location.hash = '#edit=1'; });
      type(await screen.findByTestId('contract-line-desc').then(() => 'contract-line-desc'), 'Backup');
      expect(asksBeforeLeaving()).toBe(true);
    });

    it('Done editing waits for a field that is being saved: refused, the editor stays and asks', async () => {
      window.location.hash = '#edit=1';
      await open({ status: 'active' });
      const { promise, settle } = held();
      vi.mocked(api.updateContract).mockReturnValue(promise);
      type('contract-form-notes', 'Call first');
      fireEvent.blur(screen.getByTestId('contract-form-notes'));
      press('contract-edit-toggle');
      expect(screen.getByTestId('contract-form-notes')).toHaveValue('Call first');
      await settle(resp({ error: 'no' }, 500));
      expect(question()).toBeInTheDocument();
      expect(screen.getByTestId('contract-form-notes')).toHaveValue('Call first');
    });

    it('Done editing closes by itself once the field was saved', async () => {
      window.location.hash = '#edit=1';
      await open({ status: 'active' });
      const { promise, settle } = held();
      vi.mocked(api.updateContract).mockReturnValue(promise);
      type('contract-form-notes', 'Call first');
      fireEvent.blur(screen.getByTestId('contract-form-notes'));
      press('contract-edit-toggle');
      await settle(resp({ data: {} }));
      expect(await screen.findByTestId('read-view')).toBeInTheDocument();
      expect(question()).toBeNull();
    });

    it('an address without the editor asks; the anchor of the signed agreements does not', async () => {
      window.location.hash = '#edit=1';
      await open({ status: 'active' });
      type('contract-line-desc', 'Backup');
      await act(async () => { window.location.hash = '#signed-agreements'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      expect(question()).toBeNull();
      expect(screen.getByTestId('contract-line-desc')).toHaveValue('Backup');
      await act(async () => { window.location.hash = '#other'; });
      await waitFor(() => expect(question()).toBeInTheDocument());
      expect(screen.getByTestId('contract-line-desc')).toHaveValue('Backup');
    });
  });
});
