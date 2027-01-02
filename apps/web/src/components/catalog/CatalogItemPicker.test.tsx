import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import CatalogItemPicker from './CatalogItemPicker';
import { expectWaiting } from '../../testUtils/waitingButton';
import { listCatalog, type CatalogItem } from '../../lib/api/catalog';

const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('../../lib/api/catalog', async (original) => ({
  ...(await original<typeof import('../../lib/api/catalog')>()),
  listCatalog: vi.fn(),
}));

/** What the server holds; `listCatalog` answers from it as the route does. */
let serverItems: CatalogItem[] = [];
const answer = (data: unknown, hasMore = false, status = 200) =>
  ({ ok: status < 400, status, json: async () => ({ data, hasMore }) }) as unknown as Response;

beforeEach(() => {
  vi.clearAllMocks();
  serverItems = [item()];
  vi.mocked(listCatalog).mockImplementation(async (q = {}) => {
    const needle = (q.search ?? '').toLowerCase();
    return answer(serverItems.filter((i) => `${i.name} ${i.sku ?? ''}`.toLowerCase().includes(needle)));
  });
});

function item(over: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: 'cat-1', partnerId: 'p1', itemType: 'hardware', name: 'NVMe 1TB', sku: 'NV-1', description: null,
    billingType: 'one_time', billingFrequency: null, commitmentTermMonths: null, costBasis: null, costCurrency: 'USD', markupPercent: null,
    unitOfMeasure: 'each', taxable: false, taxCategory: null, isBundle: false, isActive: true,
    createdAt: '', updatedAt: '', prices: [{ currencyCode: 'EUR', unitPrice: '120.00' }],
    ...over,
  };
}

describe('CatalogItemPicker (multi-currency #3775)', () => {
  it('shows the price-book row in the document currency — never any other price', async () => {
    render(<CatalogItemPicker items={[item()]} onSelect={vi.fn()} currencyCode="EUR" />);
    fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value: 'NV' } });
    const price = await screen.findByTestId('catalog-picker-price-cat-1');
    expect(price).toHaveTextContent('120.00');
    expect(price).not.toHaveTextContent('999');
    expect(screen.queryByTestId('catalog-picker-noprice-cat-1')).toBeNull();
  });

  it('shows the no-price note when the book has no row in that currency, and keeps the item selectable', async () => {
    const onSelect = vi.fn();
    render(<CatalogItemPicker items={[item()]} onSelect={onSelect} currencyCode="CAD" />);
    fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value: 'NV' } });
    expect(await screen.findByTestId('catalog-picker-noprice-cat-1')).toHaveTextContent('No CAD price');
    expect(screen.queryByTestId('catalog-picker-price-cat-1')).toBeNull();
    fireEvent.click(screen.getByTestId('catalog-picker-option-cat-1'));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'cat-1' }));
  });

  it('tolerates a list payload without a price book (treated as a gap)', async () => {
    serverItems = [item({ prices: undefined as unknown as CatalogItem['prices'] })];
    render(<CatalogItemPicker items={[item({ prices: undefined as unknown as CatalogItem['prices'] })]} onSelect={vi.fn()} currencyCode="USD" />);
    fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value: 'NV' } });
    expect(await screen.findByTestId('catalog-picker-noprice-cat-1')).toHaveTextContent('No USD price');
  });
});

describe('CatalogItemPicker (dropdown escapes clipping ancestors)', () => {
  // The quote editor's block collapse shell is `overflow-hidden` (grid-rows
  // animation); an `absolute` listbox inside it was cut off below the input.
  it('portals the listbox out of an overflow-hidden ancestor with fixed positioning', async () => {
    render(
      <div data-testid="clip" style={{ overflow: 'hidden' }}>
        <CatalogItemPicker items={[item()]} onSelect={vi.fn()} currencyCode="EUR" />
      </div>,
    );
    fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value: 'NV' } });
    const list = await screen.findByTestId('catalog-picker-list');
    expect(screen.getByTestId('clip').contains(list)).toBe(false);
    expect(list.style.position).toBe('fixed');
  });

  it('portals the no-results note too', async () => {
    render(
      <div data-testid="clip" style={{ overflow: 'hidden' }}>
        <CatalogItemPicker items={[item()]} onSelect={vi.fn()} currencyCode="EUR" />
      </div>,
    );
    fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value: 'zzz' } });
    const note = await screen.findByTestId('catalog-picker-noresults');
    expect(screen.getByTestId('clip').contains(note)).toBe(false);
    expect(note.style.position).toBe('fixed');
  });

  it('selects a portalled option on click (outside-click guard must not close it first)', async () => {
    const onSelect = vi.fn();
    render(<CatalogItemPicker items={[item()]} onSelect={onSelect} currencyCode="EUR" />);
    fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value: 'NV' } });
    const option = await screen.findByTestId('catalog-picker-option-cat-1');
    fireEvent.mouseDown(option);
    fireEvent.click(screen.getByTestId('catalog-picker-option-cat-1'));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'cat-1' }));
  });

  it('still closes on a mousedown outside both the input and the portalled list', async () => {
    render(<CatalogItemPicker items={[item()]} onSelect={vi.fn()} currencyCode="EUR" />);
    fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value: 'NV' } });
    await screen.findByTestId('catalog-picker-list');
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('catalog-picker-list')).toBeNull();
  });
});

describe('CatalogItemPicker (searches the whole catalog)', () => {
  const type = (value: string) => fireEvent.change(screen.getByTestId('catalog-picker-input'), { target: { value } });

  it('finds an item that is not among the loaded ones, and hands it over', async () => {
    const onSelect = vi.fn();
    serverItems = [item(), item({ id: 'cat-900', name: 'Zebra scanner', sku: 'ZB-9' })];
    render(<CatalogItemPicker items={[item()]} onSelect={onSelect} currencyCode="EUR" />);
    type('  ZB-9 ');
    fireEvent.click(await screen.findByTestId('catalog-picker-option-cat-900'));
    expect(listCatalog).toHaveBeenCalledWith(expect.objectContaining({ search: 'ZB-9', isActive: true }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'cat-900' }));
  });

  it('shows the loaded items before anything is typed, without a request', () => {
    render(<CatalogItemPicker items={[item()]} onSelect={vi.fn()} currencyCode="EUR" />);
    fireEvent.focus(screen.getByTestId('catalog-picker-input'));
    expect(screen.getByTestId('catalog-picker-option-cat-1')).toBeInTheDocument();
    expect(listCatalog).not.toHaveBeenCalled();
  });

  it('leaves bundles out of the request when the host takes none', async () => {
    render(<CatalogItemPicker items={[]} includeBundles={false} onSelect={vi.fn()} currencyCode="EUR" />);
    type('NV');
    await waitFor(() => expect(listCatalog).toHaveBeenCalledWith(expect.objectContaining({ isBundle: false })));
  });

  it('says that it searches, and "no match" only after an answer', async () => {
    let settle: (r: Response) => void = () => {};
    vi.mocked(listCatalog).mockImplementation(() => new Promise<Response>((resolve) => { settle = resolve; }));
    render(<CatalogItemPicker items={[item()]} onSelect={vi.fn()} currencyCode="EUR" />);
    type('zzz');
    expect(screen.getByTestId('catalog-picker-searching')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-picker-noresults')).toBeNull();
    await waitFor(() => expect(listCatalog).toHaveBeenCalled());
    settle(answer([]));
    expect(await screen.findByTestId('catalog-picker-noresults')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-picker-searching')).toBeNull();
  });

  it.each([
    ['a refusal', async () => answer(null, false, 500)],
    ['a lost connection', async () => { throw new Error('offline'); }],
    ['an answer without a list', async () => answer(undefined)],
  ])('does not call it "no match" after %s, and searches again on Retry', async (_name, failed) => {
    vi.mocked(listCatalog).mockImplementationOnce(failed as () => Promise<Response>);
    render(<CatalogItemPicker items={[item()]} onSelect={vi.fn()} currencyCode="EUR" />);
    type('NV');
    const error = await screen.findByTestId('catalog-picker-error');
    expect(screen.queryByTestId('catalog-picker-noresults')).toBeNull();
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('catalog-picker-option-cat-1')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-picker-error')).toBeNull();
  });

  it('drops a late answer to an earlier search', async () => {
    const pending: Record<string, (r: Response) => void> = {};
    vi.mocked(listCatalog).mockImplementation((q = {}) => new Promise<Response>((resolve) => { pending[q.search!] = resolve; }));
    render(<CatalogItemPicker items={[]} onSelect={vi.fn()} currencyCode="EUR" />);
    type('old');
    await waitFor(() => expect(pending.old).toBeDefined());
    type('new');
    await waitFor(() => expect(pending.new).toBeDefined());
    pending.new!(answer([item({ id: 'new', name: 'new' })]));
    await screen.findByTestId('catalog-picker-option-new');
    pending.old!(answer([item({ id: 'old', name: 'old' })]));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('catalog-picker-option-old')).toBeNull();
    expect(screen.getByTestId('catalog-picker-option-new')).toBeInTheDocument();
  });

  it('sends one request for a burst of keys', async () => {
    render(<CatalogItemPicker items={[]} onSelect={vi.fn()} currencyCode="EUR" />);
    type('N'); type('NV'); type('NVM');
    await screen.findByTestId('catalog-picker-option-cat-1');
    expect(listCatalog).toHaveBeenCalledTimes(1);
    expect(listCatalog).toHaveBeenCalledWith(expect.objectContaining({ search: 'NVM' }));
  });

  it('says that there are more matches than it shows', async () => {
    vi.mocked(listCatalog).mockResolvedValue(answer([item()], true));
    render(<CatalogItemPicker items={[]} onSelect={vi.fn()} currencyCode="EUR" />);
    type('NV');
    expect(await screen.findByTestId('catalog-picker-more')).toHaveTextContent('keep typing');
  });

  it('asks for the best matches first and keeps the order of the answer', async () => {
    vi.mocked(listCatalog).mockResolvedValue(answer([item({ id: 'z', name: 'Dock' }), item({ id: 'a', name: 'Cable for dock' })]));
    render(<CatalogItemPicker items={[]} onSelect={vi.fn()} currencyCode="EUR" />);
    type('dock');
    const list = await screen.findByTestId('catalog-picker-list');
    expect(listCatalog).toHaveBeenCalledWith(expect.objectContaining({ order: 'relevance' }));
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Dock'), expect.stringContaining('Cable for dock')]);
  });

  it('sends an expired session to the login page', async () => {
    vi.mocked(listCatalog).mockResolvedValue(answer(null, false, 401));
    render(<CatalogItemPicker items={[]} onSelect={vi.fn()} currencyCode="EUR" />);
    type('NV');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
    expect(screen.queryByTestId('catalog-picker-error')).toBeNull();
  });
});

describe('CatalogItemPicker: names', () => {
  it('gives the search the words that its placeholder shows, also the ones of the page', () => {
    const { rerender } = render(<CatalogItemPicker items={[]} onSelect={vi.fn()} currencyCode="EUR" />);
    const input = screen.getByTestId('catalog-picker-input') as HTMLInputElement;
    expect(input.placeholder).not.toBe('');
    expect(input).toHaveAccessibleName(input.placeholder);
    rerender(<CatalogItemPicker items={[]} onSelect={vi.fn()} currencyCode="EUR" placeholder="Add a part" />);
    expect(screen.getByRole('combobox', { name: 'Add a part' })).toBe(input);
  });
});

describe('CatalogItemPicker with the keyboard', () => {
  const two = [item(), item({ id: 'cat-2', name: 'NVMe 2TB' })];
  const input = () => screen.getByTestId('catalog-picker-input');
  const marked = () => document.getElementById(input().getAttribute('aria-activedescendant') ?? '');
  const show = (over: Partial<Parameters<typeof CatalogItemPicker>[0]> = {}) => {
    const onSelect = vi.fn();
    const view = render(<><CatalogItemPicker items={two} onSelect={onSelect} currencyCode="EUR" {...over} /><button type="button">Next</button></>);
    return { onSelect, ...view };
  };

  it('reads out the marked product, and Enter takes that one', async () => {
    const { onSelect } = show();
    await userEvent.tab();
    expect(input()).toHaveFocus();
    expect(input()).toHaveAttribute('aria-expanded', 'true');
    expect(marked()).toHaveAccessibleName(/NVMe 1TB/);
    await userEvent.keyboard('{ArrowDown}');
    expect(marked()).toHaveAccessibleName(/NVMe 2TB.*120\.00/);
    expect(marked()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('listbox')).toHaveAccessibleName();
    await userEvent.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(two[1]);
    expect(input()).toHaveFocus();
    expect(input()).not.toHaveAttribute('aria-activedescendant');
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the mark on a product when the list gets shorter', async () => {
    const { onSelect, rerender } = show();
    await userEvent.tab();
    await userEvent.keyboard('{ArrowDown}');
    rerender(<><CatalogItemPicker items={[two[0]!]} onSelect={onSelect} currencyCode="EUR" /><button type="button">Next</button></>);
    expect(marked()).toHaveAccessibleName(/NVMe 1TB/);
  });

  it('does not take a product with an Enter that is only held down', () => {
    const { onSelect } = show();
    fireEvent.focus(input());
    fireEvent.keyDown(input(), { key: 'Enter', repeat: true });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('closes the list when the field is left, and its products are no stops of their own', async () => {
    show();
    await userEvent.tab();
    expect(screen.getByTestId('catalog-picker-list')).toBeInTheDocument();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus();
    expect(screen.queryByTestId('catalog-picker-list')).toBeNull();
  });

  it('keeps the list when only the window is left', () => {
    show();
    act(() => input().focus());
    fireEvent.blur(input());
    expect(screen.getByTestId('catalog-picker-list')).toBeInTheDocument();
  });

  it('closes with Escape only its list, not what is around it', async () => {
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    show();
    await userEvent.tab();
    outer.mockClear();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('catalog-picker-list')).toBeNull();
    expect(outer).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(outer).toHaveBeenCalled();
    document.removeEventListener('keydown', outer);
  });

  it('keeps the focus while the host saves, and takes nothing meanwhile', async () => {
    const { onSelect, rerender } = show();
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    rerender(<><CatalogItemPicker items={two} onSelect={onSelect} currencyCode="EUR" disabled /><button type="button">Next</button></>);
    expectWaiting(input());
    await userEvent.keyboard('x{ArrowDown}{Enter}');
    expect(input()).toHaveValue('');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('catalog-picker-list')).toBeNull();
  });

  it('opens again with a click after a pick, once the host has saved', async () => {
    const { onSelect, rerender } = show();
    const host = (disabled: boolean) => <><CatalogItemPicker items={two} onSelect={onSelect} currencyCode="EUR" disabled={disabled} /><button type="button">Next</button></>;
    await userEvent.click(input());
    await userEvent.click(screen.getByTestId('catalog-picker-option-cat-1'));
    rerender(host(true));
    await userEvent.click(input());
    expect(screen.queryByTestId('catalog-picker-list')).toBeNull();
    rerender(host(false));
    // What was pressed while it saved does not open it by itself.
    expect(screen.queryByTestId('catalog-picker-list')).toBeNull();
    expect(input()).toHaveFocus();
    await userEvent.click(input());
    expect(screen.getByTestId('catalog-picker-list')).toBeInTheDocument();
    await userEvent.click(input());
    expect(screen.getByTestId('catalog-picker-list')).toBeInTheDocument();
  });

  it('says in a region that was there before what the search found', async () => {
    serverItems = [];
    show();
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
    await userEvent.type(input(), 'zz');
    expect(status).toHaveTextContent('Searching');
    await waitFor(() => expect(status).toHaveTextContent(screen.getByTestId('catalog-picker-noresults').textContent!));
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });
});
