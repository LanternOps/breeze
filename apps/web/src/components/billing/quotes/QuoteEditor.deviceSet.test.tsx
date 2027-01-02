import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, loadLocale } from '../../../lib/i18n';
import QuoteEditor from './QuoteEditor';
import { runLogoutHooks } from '../../../stores/logoutHooks';
import { enrichCatalogItemRequest, polishTextRequest } from '../../../lib/api/catalog';
import { addManualLine } from '../../../lib/api/quotes';
import { fetchWithAuth } from '../../../stores/auth';
import { expectReadable } from '../../../testUtils/themeContrast';

vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../lib/api/catalog', async (original) => ({
  ...(await original<typeof import('../../../lib/api/catalog')>()),
  listCatalog: vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ data: [] }) }),
  enrichCatalogItemRequest: vi.fn(), polishTextRequest: vi.fn(),
}));
vi.mock('../../../lib/api/quotes', async (original) => ({
  ...(await original<typeof import('../../../lib/api/quotes')>()),
  addManualLine: vi.fn(),
}));

const ok = (data: unknown): Response => ({ ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data }) }) as never;
const block = { id: 'b1', quoteId: 'q1', orgId: 'org1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '' };
const quote = {
  id: 'q1', quoteNumber: null, partnerId: 'p1', orgId: 'org1', siteId: null, status: 'draft', currencyCode: 'USD',
  issueDate: null, expiryDate: null, subtotal: '0.00', taxRate: null, taxTotal: '0.00', total: '0.00',
  oneTimeTotal: '0.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00', billToName: null,
  introNotes: null, terms: null, termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
  convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: null, createdAt: '', updatedAt: '',
};
const line = (over: Record<string, unknown> = {}) => ({
  id: 'l1', quoteId: 'q1', blockId: 'b1', orgId: 'org1', sourceType: 'manual', catalogItemId: null,
  parentLineId: null, unitCost: null, sku: null, partNumber: null, name: 'Servers', description: null,
  quantity: '12.00', unitPrice: '40.00', taxable: false, customerVisible: true, lineTotal: '480.00',
  recurrence: 'monthly', termMonths: null, billingFrequency: null, sortOrder: 0, createdAt: '',
  contractLineType: 'per_device_role', deviceRoles: ['server'], deviceGroupId: null, deviceGroupName: null,
  siteId: null, siteName: null, includedQuantity: null, overageMode: null, overageUnitPrice: null,
  descriptorUnresolved: false, ...over,
});

function mount(lines: unknown[] = []) {
  return render(<QuoteEditor detail={{ quote, blocks: [block], lines } as never} onChanged={vi.fn()} />);
}

describe('QuoteEditor device-set lines', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runLogoutHooks(); // drops a read that a case left without an answer
    vi.mocked(addManualLine).mockResolvedValue(ok({}));
    vi.mocked(fetchWithAuth).mockImplementation(async (path) => {
      if (String(path).includes('device-set-estimate')) return ok([{ lineId: 'l1', counted: 15, billed: 15 }]);
      return ok([]);
    });
  });

  it('shows the descriptor block only for recurring lines and clears it on one-time', async () => {
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    expect(screen.queryByTestId('quote-manual-device-set-b1')).toBeNull();
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'monthly' } });
    fireEvent.click(screen.getByTestId('quote-manual-device-set-toggle-b1'));
    expect(screen.getByTestId('quote-manual-device-set-type-b1')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'one_time' } });
    expect(screen.queryByTestId('quote-manual-device-set-b1')).toBeNull();
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'monthly' } });
    expect(screen.getByTestId('quote-manual-device-set-toggle-b1')).not.toBeChecked();
  });

  it('hides quantity, blocks incomplete descriptors, and omits quantity from create', async () => {
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    fireEvent.change(screen.getByTestId('quote-manual-name-b1'), { target: { value: 'Managed devices' } });
    fireEvent.change(screen.getByTestId('quote-manual-price-b1'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'monthly' } });
    fireEvent.click(screen.getByTestId('quote-manual-device-set-toggle-b1'));
    expect(screen.queryByTestId('quote-manual-qty-b1')).toBeNull();
    fireEvent.change(screen.getByTestId('quote-manual-device-set-type-b1'), { target: { value: 'per_device_role' } });
    expect(screen.getByTestId('quote-manual-add-b1')).toBeDisabled();
    fireEvent.change(screen.getByTestId('quote-manual-device-set-type-b1'), { target: { value: 'per_device' } });
    await waitFor(() => expect(screen.getByTestId('quote-manual-add-b1')).toBeEnabled());
    fireEvent.click(screen.getByTestId('quote-manual-add-b1'));
    await waitFor(() => expect(addManualLine).toHaveBeenCalled());
    expect(vi.mocked(addManualLine).mock.calls[0]![1]).not.toHaveProperty('quantity');
  });

  it('takes no change while the line is being added, so that none is lost with the answer, and is ready for the next line then', async () => {
    let answer!: (r: Response) => void;
    vi.mocked(addManualLine).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const user = userEvent.setup();
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    await user.type(screen.getByTestId('quote-manual-name-b1'), 'Managed devices');
    fireEvent.change(screen.getByTestId('quote-manual-price-b1'), { target: { value: '5' } });
    await user.type(screen.getByTestId('quote-manual-cost-b1'), '4');
    await user.selectOptions(screen.getByTestId('quote-manual-recurrence-b1'), 'monthly');
    await user.click(screen.getByTestId('quote-manual-device-set-toggle-b1'));
    await user.click(screen.getByTestId('quote-manual-device-set-allowance-b1'));
    await user.type(screen.getByRole('spinbutton', { name: 'Included quantity' }), '5');
    await user.type(screen.getByRole('spinbutton', { name: 'Overage price' }), '2');
    await waitFor(() => expect(screen.getByTestId('quote-manual-add-b1')).toBeEnabled());
    const name = screen.getByTestId('quote-manual-name-b1');
    await user.click(screen.getByTestId('quote-manual-add-b1'));

    const form = screen.getByTestId('quote-block-add-line-b1');
    // The search of the AI lookup is no field of the line.
    const fields = [...form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input,select,textarea')]
      .filter((field) => !field.dataset.testid?.startsWith('catalog-enrich'));
    expect(fields.length).toBeGreaterThan(14);
    const isText = (field: Element) => field.matches('textarea,input:not([type=checkbox],[type=radio])');
    const open = fields.filter((field) => (isText(field) ? !(field as HTMLInputElement).readOnly : field.getAttribute('aria-disabled') !== 'true'));
    expect(open.map((field) => field.outerHTML)).toEqual([]);

    await user.type(name, ' too');
    expect(name).toHaveFocus();
    expect(name).toHaveValue('Managed devices');
    for (const field of fields.filter((f) => f.matches('[type=checkbox],[type=radio]')) as HTMLInputElement[]) {
      const before = field.checked;
      await user.click(field);
      expect(field.checked, field.outerHTML).toBe(before);
    }
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'one_time' } });
    fireEvent.change(screen.getByTestId('quote-manual-device-set-type-b1'), { target: { value: 'per_seat' } });
    expect(screen.getByTestId('quote-manual-recurrence-b1')).toHaveValue('monthly');
    expect(screen.getByTestId('quote-manual-device-set-type-b1')).toHaveValue('per_device');

    await act(async () => answer(ok({})));
    await waitFor(() => expect(name).toHaveValue(''));
    await user.type(name, 'Next');
    expect(name).toHaveValue('Next');
    await user.selectOptions(screen.getByTestId('quote-manual-recurrence-b1'), 'annual');
    expect(screen.getByTestId('quote-manual-recurrence-b1')).toHaveValue('annual');
  });

  it.each(['while it is added', 'after it was added'])('an AI answer that comes %s does not fill the form of the next line', async (when) => {
    let added!: (r: Response) => void;
    let filled!: (r: Response) => void;
    let tidied!: (r: Response) => void;
    vi.mocked(addManualLine).mockImplementation(() => new Promise((resolve) => { added = resolve; }));
    vi.mocked(enrichCatalogItemRequest).mockImplementation(() => new Promise((resolve) => { filled = resolve; }));
    vi.mocked(polishTextRequest).mockImplementation(() => new Promise((resolve) => { tidied = resolve; }));
    const draft = { name: 'From the lookup', description: 'Late', itemType: 'hardware', unitOfMeasure: 'each', taxable: true, taxCategory: null };
    const late = async () => {
      await act(async () => filled(ok({ draft, priceGuidance: null, estimatedCost: 80, provenance: {} })));
      await act(async () => tidied(ok({ name: 'Tidied', description: null, changed: true, factChanges: null })));
    };
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    const name = screen.getByTestId('quote-manual-name-b1');
    fireEvent.change(name, { target: { value: 'servers' } });
    fireEvent.change(screen.getByTestId('quote-manual-price-b1'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('catalog-enrich-input-quote-b1'), { target: { value: 'UPS' } });
    fireEvent.click(screen.getByTestId('catalog-enrich-btn-quote-b1'));
    fireEvent.click(screen.getByTestId('polish-btn-quote-manual-b1'));
    fireEvent.click(screen.getByTestId('quote-manual-add-b1'));
    if (when === 'while it is added') {
      await late();
      expect(name).toHaveValue('servers');
    }
    await act(async () => added(ok({})));
    await waitFor(() => expect(name).toHaveValue(''));
    if (when === 'after it was added') await late();
    expect(name).toHaveValue('');
    expect(screen.getByTestId('quote-manual-cost-b1')).toHaveValue(null);
    expect(screen.queryByTestId('polish-apply-quote-manual-b1')).toBeNull();
  });

  it.each(['while it is added', 'after it was refused'])('an auto-fill that comes %s fills the form of a refused line', async (when) => {
    let answered!: (r: Response) => void;
    let filled!: (r: Response) => void;
    vi.mocked(addManualLine).mockImplementation(() => new Promise((resolve) => { answered = resolve; }));
    vi.mocked(enrichCatalogItemRequest).mockImplementation(() => new Promise((resolve) => { filled = resolve; }));
    const draft = { name: 'From the lookup', description: 'Late', itemType: 'hardware', unitOfMeasure: 'each', taxable: true, taxCategory: null };
    const fill = () => act(async () => filled(ok({ draft, priceGuidance: 'about 80', estimatedCost: 80, provenance: {} })));
    const refuse = () => act(async () => answered({ ok: false, status: 500, statusText: '', json: async () => ({ error: 'no' }) } as unknown as Response));
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    const name = screen.getByTestId('quote-manual-name-b1');
    fireEvent.change(name, { target: { value: 'servers' } });
    fireEvent.change(screen.getByTestId('quote-manual-price-b1'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('catalog-enrich-input-quote-b1'), { target: { value: 'UPS' } });
    fireEvent.click(screen.getByTestId('catalog-enrich-btn-quote-b1'));
    fireEvent.click(screen.getByTestId('quote-manual-add-b1'));
    if (when === 'while it is added') {
      await fill();
      expect(name).toHaveValue('servers');
      expect(screen.queryByTestId('catalog-enrich-guidance-quote-b1')).toBeNull();
      await refuse();
    } else {
      await refuse();
      await fill();
    }
    await waitFor(() => expect(name).toHaveValue('From the lookup'));
    expect(screen.getByTestId('quote-manual-cost-b1')).toHaveValue(80);
    expect(screen.getByTestId('catalog-enrich-guidance-quote-b1')).toHaveTextContent('about 80');
  });

  it('an auto-fill that is dropped with the added line shows no estimate', async () => {
    let answered!: (r: Response) => void;
    let filled!: (r: Response) => void;
    vi.mocked(addManualLine).mockImplementation(() => new Promise((resolve) => { answered = resolve; }));
    vi.mocked(enrichCatalogItemRequest).mockImplementation(() => new Promise((resolve) => { filled = resolve; }));
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    const name = screen.getByTestId('quote-manual-name-b1');
    fireEvent.change(name, { target: { value: 'servers' } });
    fireEvent.change(screen.getByTestId('quote-manual-price-b1'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('catalog-enrich-input-quote-b1'), { target: { value: 'UPS' } });
    fireEvent.click(screen.getByTestId('catalog-enrich-btn-quote-b1'));
    fireEvent.click(screen.getByTestId('quote-manual-add-b1'));
    await act(async () => filled(ok({ draft: { name: 'Late', description: null, itemType: 'hardware', unitOfMeasure: 'each', taxable: false, taxCategory: null }, priceGuidance: 'about 80', estimatedCost: 80, provenance: {} })));
    await act(async () => answered(ok({})));
    await waitFor(() => expect(name).toHaveValue(''));
    expect(screen.queryByTestId('catalog-enrich-guidance-quote-b1')).toBeNull();
    expect(screen.getByTestId('catalog-enrich-btn-quote-b1')).toHaveAttribute('aria-busy', 'false');
  });

  it('renders live-count drift and orphaned-reference chips', async () => {
    mount([
      line(),
      line({ id: 'l2', name: 'VIP', contractLineType: 'per_device_group', deviceRoles: null, deviceGroupName: 'VIP Laptops', descriptorUnresolved: true }),
    ]);
    expect(await screen.findByTestId('quote-line-device-set-drift-l1')).toHaveTextContent('12 → 15');
    expect(screen.getByTestId('quote-line-device-set-orphan-l2')).toHaveTextContent('VIP Laptops');
    expect(screen.queryByTestId('quote-line-qty-l1')).toBeNull();
    for (const id of ['quote-line-device-set-drift-l1', 'quote-line-device-set-orphan-l2']) {
      expectReadable(id, screen.getByTestId(id).className, [], ['card']);
    }
  });

  it('uses the same canonical IoT and NAS nouns as customer renderers', async () => {
    mount([line({ deviceRoles: ['iot', 'nas'] })]);
    expect(await screen.findByTestId('quote-line-device-set-summary-l1')).toHaveTextContent('12 IoT devices, NAS devices');
  });

  it('uses fieldsets, legends, radios, and labelled inputs for both allowance editors', async () => {
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'monthly' } });
    fireEvent.click(screen.getByTestId('quote-manual-device-set-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-manual-device-set-allowance-b1'));

    const createAllowance = screen.getByTestId('quote-manual-device-set-allowance-group-b1');
    expect(createAllowance.tagName).toBe('FIELDSET');
    const createMode = within(createAllowance).getByRole('group', { name: 'Above the allowance' });
    expect(within(createMode).getByRole('radio', { name: 'Bill each extra unit' })).toBeChecked();
    expect(within(createMode).getByRole('radio', { name: 'Report for review' })).not.toBeChecked();
    expect(within(createAllowance).getByRole('spinbutton', { name: 'Included quantity' })).toBeInTheDocument();
    expect(within(createAllowance).getByRole('spinbutton', { name: 'Overage price' })).toBeInTheDocument();
  });

  it('uses the same allowance fieldset and radio semantics for an existing line', async () => {
    mount([line({ includedQuantity: '25', overageMode: 'bill', overageUnitPrice: '12' })]);
    const allowance = await screen.findByTestId('quote-line-device-set-allowance-l1');
    expect(allowance.tagName).toBe('FIELDSET');
    const mode = within(allowance).getByRole('group', { name: 'Above the allowance' });
    expect(within(mode).getByRole('radio', { name: 'Bill each extra unit' })).toBeChecked();
    expect(within(mode).getByRole('radio', { name: 'Report for review' })).not.toBeChecked();
    expect(within(allowance).getByRole('spinbutton', { name: 'Included quantity' })).toBeInTheDocument();
    expect(within(allowance).getByRole('spinbutton', { name: 'Overage price' })).toBeInTheDocument();
  });

  // #4937 — the sr-only legend, the *enable-the-allowance* checkbox and the
  // number input all rendered `deviceSet.includedLabel`, so the visible form
  // read "Included quantity ☐ / Included quantity [ ]" and a screen reader
  // heard the same string three times. Mirrors the contract editor: the
  // checkbox names the ACTION, the legend names the GROUP, and only the number
  // input is "Included quantity".
  it('gives the create-form allowance group, toggle and quantity input three distinct names', () => {
    mount();
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'monthly' } });
    fireEvent.click(screen.getByTestId('quote-manual-device-set-toggle-b1'));
    fireEvent.click(screen.getByTestId('quote-manual-device-set-allowance-b1'));

    const createAllowance = screen.getByTestId('quote-manual-device-set-allowance-group-b1');
    expect(screen.getByRole('group', { name: 'Quantity allowance' })).toBe(createAllowance);
    expect(within(createAllowance).getByRole('checkbox', { name: 'Include a fixed quantity, then handle extras' })).toBeChecked();
    expect(within(createAllowance).getByRole('spinbutton', { name: 'Included quantity' })).toBeInTheDocument();
    expect(within(createAllowance).getAllByText('Included quantity')).toHaveLength(1);
  });

  it('gives an existing line allowance group, toggle and quantity input three distinct names', async () => {
    mount([line({ includedQuantity: '25', overageMode: 'bill', overageUnitPrice: '12' })]);
    const allowance = await screen.findByTestId('quote-line-device-set-allowance-l1');
    expect(screen.getByRole('group', { name: 'Quantity allowance' })).toBe(allowance);
    expect(within(allowance).getByRole('checkbox', { name: 'Include a fixed quantity, then handle extras' })).toBeChecked();
    expect(within(allowance).getByRole('spinbutton', { name: 'Included quantity' })).toBeInTheDocument();
    expect(within(allowance).getAllByText('Included quantity')).toHaveLength(1);
  });

  it('shows an inline error and manual runAction refresh when the live count check fails', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (path, init) => {
      if (String(path).includes('device-set-estimate')) throw new Error('offline');
      return ok(init?.method === 'POST' ? {} : []);
    });
    mount([line()]);

    expect(await screen.findByTestId('quote-line-device-set-estimate-error-l1')).toHaveTextContent('Couldn’t check the live device count.');
    fireEvent.click(screen.getByTestId('quote-line-device-set-refresh-l1'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
      '/quotes/q1/lines/refresh-device-counts',
      { method: 'POST' },
    ));
  });

  describe('when the sites or device groups could not be read', () => {
    const serve = (over: { sites?: () => Promise<Response>; groups?: () => Promise<Response> }) =>
      vi.mocked(fetchWithAuth).mockImplementation(async (path) => {
        const url = String(path);
        if (url.includes('device-set-estimate')) return ok([{ lineId: 'l1', counted: 12, billed: 12 }]);
        if (url.startsWith('/orgs/sites')) return over.sites ? over.sites() : ok([{ id: 's1', name: 'Head office' }]);
        if (url.startsWith('/device-groups')) return over.groups ? over.groups() : ok([{ id: 'g1', name: 'VIP', type: 'static' }]);
        return ok([]);
      });
    const refused = async () => ({ ok: false, status: 500, statusText: 'ERR', json: vi.fn().mockResolvedValue({}) }) as unknown as Response;
    const openForm = (type: string) => {
      fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b1'));
      fireEvent.click(screen.getByTestId('quote-line-mode-b1-manual'));
      fireEvent.change(screen.getByTestId('quote-manual-name-b1'), { target: { value: 'Managed devices' } });
      fireEvent.change(screen.getByTestId('quote-manual-price-b1'), { target: { value: '5' } });
      fireEvent.change(screen.getByTestId('quote-manual-recurrence-b1'), { target: { value: 'monthly' } });
      fireEvent.click(screen.getByTestId('quote-manual-device-set-toggle-b1'));
      fireEvent.change(screen.getByTestId('quote-manual-device-set-type-b1'), { target: { value: type } });
    };

    it.each(['per_device', 'per_device_role'])('blocks a %s line until the sites were read', async (type) => {
      serve({ sites: refused });
      mount();
      openForm(type);
      if (type === 'per_device_role') fireEvent.click(screen.getAllByRole('checkbox', { name: 'Server' })[0]!);
      const error = await screen.findByTestId('quote-manual-device-set-site-error-b1');
      expect(error).toHaveTextContent('could not be read');
      expect(screen.getByTestId('quote-manual-device-set-site-b1')).toBeDisabled();
      expect(screen.getByTestId('quote-manual-device-set-site-b1')).not.toHaveTextContent('All sites');
      expect(screen.getByTestId('quote-manual-add-b1')).toBeDisabled();

      serve({});
      fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByTestId('quote-manual-device-set-site-b1')).toBeEnabled());
      expect(screen.getByTestId('quote-manual-device-set-site-b1')).toHaveTextContent('All sites');
      expect(screen.getByTestId('quote-manual-device-set-site-b1')).toHaveTextContent('Head office');
      expect(screen.queryByTestId('quote-manual-device-set-site-error-b1')).toBeNull();
      expect(screen.getByTestId('quote-manual-add-b1')).toBeEnabled();
    });

    it.each([
      ['per_device', 'site', 'siteId'],
      ['per_device_group', 'group', 'deviceGroupId'],
    ])('forgets the chosen value of a %s line when the customer changes', async (type, field, key) => {
      serve({});
      const view = mount();
      openForm(type);
      const select = () => screen.getByTestId(`quote-manual-device-set-${field}-b1`) as HTMLSelectElement;
      await waitFor(() => expect(select().options.length).toBeGreaterThan(1));
      const former = [...select().options].map((o) => o.value).find(Boolean)!;
      fireEvent.change(select(), { target: { value: former } });
      expect(select()).toHaveValue(former);
      const moved = { ...block, orgId: 'org2' };
      view.rerender(<QuoteEditor detail={{ quote: { ...quote, orgId: 'org2' }, blocks: [moved], lines: [] } as never} onChanged={vi.fn()} />);
      await waitFor(() => expect(select()).toBeEnabled());
      expect(select()).toHaveValue('');
      expect(screen.getByTestId('quote-manual-name-b1')).toHaveValue('Managed devices');
      if (type === 'per_device_group') {
        // A group line needs a group: nothing to add until one is chosen again.
        expect(screen.getByTestId('quote-manual-add-b1')).toBeDisabled();
        return;
      }
      fireEvent.click(screen.getByTestId('quote-manual-add-b1'));
      await waitFor(() => expect(addManualLine).toHaveBeenCalled());
      expect((vi.mocked(addManualLine).mock.calls[0]![1] as Record<string, unknown>)[key] ?? null).toBeNull();
    });

    it('blocks the choice while the sites are still being read', async () => {
      serve({ sites: () => new Promise<Response>(() => {}) });
      mount();
      openForm('per_device');
      expect(screen.getByTestId('quote-manual-device-set-site-b1')).toBeDisabled();
      expect(screen.getByTestId('quote-manual-add-b1')).toBeDisabled();
    });

    it('does not block a per-seat line, which has no site', async () => {
      serve({ sites: refused, groups: refused });
      mount();
      openForm('per_seat');
      expect(screen.getByTestId('quote-manual-add-b1')).toBeEnabled();
    });

    it('names the kind of a device group in the language of the page', async () => {
      await loadLocale('de-DE');
      await i18n.changeLanguage('de-DE');
      try {
        serve({});
        mount();
        openForm('per_device_group');
        expect(await screen.findByRole('option', { name: 'VIP · Statisch' })).toBeInTheDocument();
      } finally {
        await i18n.changeLanguage('en');
      }
    });

    it('says that the device groups could not be read, keeps the sites, and reads again on Retry', async () => {
      serve({ groups: refused });
      mount();
      openForm('per_device_group');
      const error = await screen.findByTestId('quote-manual-device-set-group-error-b1');
      expect(screen.getByTestId('quote-manual-device-set-group-b1')).toBeDisabled();
      fireEvent.change(screen.getByTestId('quote-manual-device-set-type-b1'), { target: { value: 'per_device' } });
      await waitFor(() => expect(screen.getByTestId('quote-manual-device-set-site-b1')).toHaveTextContent('Head office'));
      expect(screen.queryByTestId('quote-manual-device-set-site-error-b1')).toBeNull();
      fireEvent.change(screen.getByTestId('quote-manual-device-set-type-b1'), { target: { value: 'per_device_group' } });
      serve({});
      fireEvent.click(within(screen.getByTestId('quote-manual-device-set-group-error-b1')).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByTestId('quote-manual-device-set-group-b1')).toHaveTextContent('VIP'));
      expect(error).not.toBeInTheDocument();
    });

    it('locks the site of an existing line until the sites were read, and offers Retry', async () => {
      serve({ sites: refused });
      mount([line({ siteId: 's1', siteName: 'Head office' })]);
      const error = await screen.findByTestId('quote-line-device-set-picker-error-l1');
      const select = screen.getByTestId('quote-line-device-set-site-l1');
      expect(select).toBeDisabled();
      // The stored choice stays readable; it never turns into "All sites".
      expect(select).toHaveDisplayValue('Head office');
      serve({});
      fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByTestId('quote-line-device-set-site-l1')).toBeEnabled());
      expect(screen.queryByTestId('quote-line-device-set-picker-error-l1')).toBeNull();
    });
  });
});
