import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContractEditor from './ContractEditor';
import { fetchWithAuth } from '../../stores/auth';
import * as api from '../../lib/api/contracts';
import * as catalog from '../../lib/api/catalog';
import type { ContractLine } from '../../lib/api/contracts';

// The signed agreements under the lines read on their own; not under test here.
vi.mock('./ContractAgreementsSection', () => ({ default: () => null }));
vi.mock('./ContractDeliverablesSection', () => ({ default: () => null }));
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
vi.mock('../../lib/api/catalog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/catalog')>()),
  listCatalog: vi.fn(),
  resolveCatalogPrice: vi.fn(),
}));
vi.mock('../../lib/api/contracts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/contracts')>()),
  updateContract: vi.fn(), addContractLine: vi.fn(), removeContractLine: vi.fn(),
  updateContractLine: vi.fn(), getContractEstimate: vi.fn(),
}));

const resp = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'x', json: async () => payload }) as unknown as Response;

const contract = {
  autopayExcluded: false,
  id: 'ct-1', partnerId: 'p1', orgId: 'org-1', name: 'Example agreement', status: 'draft', billingTiming: 'advance',
  intervalMonths: 1, startDate: '2026-06-01', endDate: null, nextBillingAt: null, autoIssue: false, autoRenew: false,
  renewalTermMonths: null, renewalNoticeDays: null, currencyCode: 'USD', notes: null, terms: null,
  createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
} as const;
const line = (id: string, description: string): ContractLine => ({
  id, contractId: 'ct-1', orgId: 'org-1', lineType: 'manual', description,
  catalogItemId: null, unitPrice: '10.00', manualQuantity: '1',
  includedQuantity: null, overageMode: null, overageUnitPrice: null, siteId: null, siteName: null, deviceRoles: null,
  deviceGroupId: null, deviceGroupName: null, deviceGroup: null, site: null, taxable: false, sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
});
const product = { id: 'cat-1', name: 'Firewall', itemType: 'service', isActive: true, isBundle: false, taxable: false, sku: null, prices: [] };

/** What the server holds; the page reads it again after each change. */
let stored: ContractLine[];
function Host() {
  const [lines, setLines] = useState(stored);
  return (
    <ContractEditor
      detail={{ autopayEnabled: false, contract, lines, periods: [] }}
      onChanged={async () => { await Promise.resolve(); setLines(stored); return true; }}
    />
  );
}

/** What has the focus and can take a key: a browser takes it from a disabled or inert control, jsdom does not. */
function focused(): Element | null {
  const active = document.activeElement;
  return active && active !== document.body && !active.matches(':disabled') && !active.closest('[inert]') ? active : null;
}
const press = async (user: ReturnType<typeof userEvent.setup>, el: HTMLElement, key = '{Enter}') => {
  act(() => el.focus());
  await user.keyboard(key);
};
function held<T>() {
  let release!: (value: T) => void;
  const answer = new Promise<T>((resolve) => { release = resolve; });
  return { answer, release };
}

beforeEach(() => {
  vi.clearAllMocks();
  stored = [line('l1', 'Support'), line('l2', 'Backup'), line('l3', 'Antivirus')];
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    if (String(url).startsWith('/orgs/')) return resp({ data: [{ id: 'org-1', name: 'Example org' }] });
    return resp({ data: [] });
  });
  vi.mocked(api.getContractEstimate).mockResolvedValue(resp({ data: null }));
  vi.mocked(catalog.listCatalog).mockResolvedValue(resp({ data: [product] }));
  vi.mocked(catalog.resolveCatalogPrice).mockResolvedValue(resp({ data: { unitPrice: '25.00', taxable: false, source: 'price_book' } }));
  vi.mocked(api.addContractLine).mockImplementation(async (_id, input) => {
    stored = [...stored, line('l9', (input as { description: string }).description)];
    return resp({ data: { id: 'l9' } });
  });
  vi.mocked(api.removeContractLine).mockImplementation(async (_id, lineId) => {
    stored = stored.filter((l) => l.id !== lineId);
    return resp({ data: { ok: true } });
  });
  vi.mocked(api.updateContractLine).mockImplementation(async (_id, lineId, patch) => {
    stored = stored.map((l) => (l.id === lineId ? { ...l, ...patch } as ContractLine : l));
    return resp({ data: {} });
  });
});

describe('ContractEditor: the keyboard keeps its place from line to line', () => {
  const search = () => screen.findByTestId('contract-line-catalog-picker-input');
  async function pick(user: ReturnType<typeof userEvent.setup>) {
    act(() => screen.getByTestId('contract-line-catalog-picker-input').focus());
    await screen.findByTestId('contract-line-catalog-picker-option-cat-1');
    await user.keyboard('{Enter}');
    await screen.findByTestId('contract-line-catalog-picked');
  }

  it('goes from the product to its quantity, and from Add to the search for the next one', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await search();
    await user.selectOptions(screen.getByTestId('contract-line-type'), 'manual');
    await pick(user);
    expect(focused()).toBe(screen.getByTestId('contract-line-qty'));
    // The quantity is selected, so the first digit takes its place.
    await user.keyboard('5');
    expect(screen.getByTestId('contract-line-qty')).toHaveValue(5);

    await waitFor(() => expect(screen.getByTestId('add-line-btn')).toBeEnabled());
    await press(user, screen.getByTestId('add-line-btn'));
    await waitFor(() => expect(focused()).toBe(screen.queryByTestId('contract-line-catalog-picker-input')));
    expect(api.addContractLine).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.addContractLine).mock.calls[0]![1]).toMatchObject({ catalogItemId: 'cat-1', manualQuantity: '5' });
    // The list waits until the person asks for it, so the next Enter takes no product.
    expect(screen.queryByTestId('contract-line-catalog-picker-list')).toBeNull();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('contract-line-catalog-picked')).toBeNull();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('contract-line-catalog-picker-list')).toBeInTheDocument();
  });

  it('a product on a line without a quantity of its own leads to its price', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await search();
    await pick(user);
    expect(focused()).toBe(screen.getByTestId('contract-line-price'));
  });

  it('ties the reason to the price of a product that has none', async () => {
    vi.mocked(catalog.resolveCatalogPrice).mockResolvedValue(resp({ code: 'NO_PRICE_FOR_CURRENCY' }, 409));
    const user = userEvent.setup();
    render(<Host />);
    await search();
    await pick(user);
    await screen.findByTestId('contract-line-price-missing');
    expect(screen.getByTestId('contract-line-price')).toHaveAccessibleDescription(/USD/);
  });

  it('taking the product off again leads back to the search', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await search();
    await pick(user);
    await press(user, screen.getByRole('button', { name: 'Clear catalog link' }));
    expect(focused()).toBe(screen.getByTestId('contract-line-catalog-picker-input'));
    expect(screen.queryByTestId('contract-line-catalog-picker-list')).toBeNull();
  });

  it('holds Add while the line is sent, and takes no second press', async () => {
    const { answer, release } = held<Response>();
    vi.mocked(api.addContractLine).mockReturnValue(answer);
    const user = userEvent.setup();
    render(<Host />);
    await search();
    await user.type(screen.getByTestId('contract-line-desc'), 'Setup');
    const add = screen.getByTestId('add-line-btn');
    await press(user, add);
    expect(focused()).toBe(add);
    expect(add).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(api.addContractLine).toHaveBeenCalledTimes(1);
    // Refused: the person is where they were and can press again.
    await act(async () => release(resp({ error: 'no' }, 500)));
    await waitFor(() => expect(add).not.toHaveAttribute('aria-disabled', 'true'));
    expect(focused()).toBe(add);
  });

  it('a quantity that the server refuses gets the focus, with the reason', async () => {
    vi.mocked(api.addContractLine).mockResolvedValue(resp({
      error: 'Validation failed', details: { fieldErrors: { manualQuantity: ['bad'] } },
    }, 400));
    const user = userEvent.setup();
    render(<Host />);
    await search();
    await user.selectOptions(screen.getByTestId('contract-line-type'), 'manual');
    await user.type(screen.getByTestId('contract-line-desc'), 'Setup');
    await press(user, screen.getByTestId('add-line-btn'));
    await screen.findByTestId('contract-line-qty-error');
    expect(focused()).toBe(screen.getByTestId('contract-line-qty'));
    expect(screen.getByTestId('contract-line-qty')).toHaveAccessibleDescription(/quantity/i);
    expect(screen.getByTestId('contract-line-qty')).toHaveAccessibleName('Quantity');
  });

  it('a late answer to Add leaves the focus where the person went meanwhile', async () => {
    const { answer, release } = held<Response>();
    vi.mocked(api.addContractLine).mockReturnValue(answer);
    const user = userEvent.setup();
    render(<Host />);
    await search();
    await user.type(screen.getByTestId('contract-line-desc'), 'Setup');
    await press(user, screen.getByTestId('add-line-btn'));
    act(() => screen.getByTestId('contract-form-name').focus());
    await act(async () => release(resp({ data: { id: 'l9' } })));
    await waitFor(() => expect(screen.getByTestId('contract-line-desc')).toHaveValue(''));
    expect(focused()).toBe(screen.getByTestId('contract-form-name'));
  });

  it('without a catalog, Add leads to the description of the next line', async () => {
    vi.mocked(catalog.listCatalog).mockResolvedValue(resp({ data: [] }));
    const user = userEvent.setup();
    render(<Host />);
    await user.type(screen.getByTestId('contract-line-desc'), 'Setup');
    await press(user, screen.getByTestId('add-line-btn'));
    await waitFor(() => expect(screen.getByTestId('contract-line-desc')).toHaveValue(''));
    expect(focused()).toBe(screen.getByTestId('contract-line-desc'));
  });

  it('after Save line the focus is on the line, and Save holds it meanwhile', async () => {
    const { answer, release } = held<void>();
    const save = vi.mocked(api.updateContractLine).getMockImplementation()!;
    vi.mocked(api.updateContractLine).mockImplementation(async (...args) => { await answer; return save(...args); });
    const user = userEvent.setup();
    render(<Host />);
    await press(user, await screen.findByTestId('line-edit-1'));
    await user.type(screen.getByTestId('line-edit-desc-1'), ' plus');
    const button = screen.getByTestId('line-edit-save-1');
    await press(user, button);
    expect(focused()).toBe(button);
    await user.keyboard('{Enter}');
    expect(api.updateContractLine).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await waitFor(() => expect(screen.queryByTestId('line-edit-form-1')).toBeNull());
    await waitFor(() => expect(focused()).toBe(screen.getByTestId('line-edit-1')));
    expect(screen.getByTestId('line-edit-1')).toHaveAccessibleName('Edit: Backup plus');
  });

  it('a refused Save line leaves the focus on Save', async () => {
    vi.mocked(api.updateContractLine).mockResolvedValue(resp({ error: 'no' }, 500));
    const user = userEvent.setup();
    render(<Host />);
    await press(user, await screen.findByTestId('line-edit-0'));
    await user.type(screen.getByTestId('line-edit-desc-0'), ' plus');
    await press(user, screen.getByTestId('line-edit-save-0'));
    await waitFor(() => expect(screen.getByTestId('line-edit-save-0')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(api.updateContractLine).toHaveBeenCalledTimes(1);
    expect(focused()).toBe(screen.getByTestId('line-edit-save-0'));
  });

  async function remove(user: ReturnType<typeof userEvent.setup>, idx: number) {
    await press(user, screen.getByTestId(`line-remove-${idx}`));
    await press(user, await screen.findByTestId('contract-line-remove-confirm'));
  }

  it('Remove names its line, and the next line has the focus after it', async () => {
    const user = userEvent.setup();
    render(<Host />);
    expect(await screen.findByRole('button', { name: 'Remove: Backup' })).toBe(screen.getByTestId('line-remove-1'));
    await remove(user, 1);
    await waitFor(() => expect(screen.queryByText('Backup')).toBeNull());
    await waitFor(() => expect(focused()?.closest('tr')).toHaveTextContent('Antivirus'));
  });

  it('a retired block, which has no buttons, takes the focus on its name', async () => {
    stored = [{ ...line('l1', 'Hours'), lineType: 'hour_block', hourBlockHasHistory: true }, line('l2', 'Backup')] as ContractLine[];
    vi.mocked(api.removeContractLine).mockImplementation(async () => {
      stored = stored.map((l) => (l.id === 'l1' ? { ...l, hourBlockRetiredAt: '2026-07-01T00:00:00Z' } as ContractLine : l));
      return resp({ data: { ok: true, retired: true } });
    });
    const user = userEvent.setup();
    render(<Host />);
    await screen.findByTestId('line-remove-0');
    await remove(user, 0);
    await waitFor(() => expect(screen.queryByTestId('line-remove-0')).toBeNull());
    await waitFor(() => expect(focused()).toHaveTextContent(/^Hours$/));
  });

  it('asks nothing about a line that is gone and still on screen', async () => {
    const user = userEvent.setup();
    render(<ContractEditor detail={{ autopayEnabled: false, contract, lines: stored, periods: [] }} onChanged={vi.fn()} />);
    await screen.findByTestId('line-remove-1');
    await remove(user, 1);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(focused()).toBe(screen.getByTestId('line-remove-1')));
    expect(screen.getByTestId('line-remove-1')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('after the last line of several it is the one before', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await screen.findByTestId('line-remove-2');
    await remove(user, 2);
    await waitFor(() => expect(focused()?.closest('tr')).toHaveTextContent('Backup'));
  });

  it('after the only line it is the list, which has a name', async () => {
    stored = [line('l1', 'Support')];
    const user = userEvent.setup();
    render(<Host />);
    await screen.findByTestId('line-remove-0');
    await remove(user, 0);
    await waitFor(() => expect(focused()).toBe(screen.getByTestId('contract-editor-lines-scroll')));
    expect(focused()).toHaveAccessibleName('Contract lines');
  });
});
