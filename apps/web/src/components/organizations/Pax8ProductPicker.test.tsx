import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Pax8ProductPicker from './Pax8ProductPicker';
import { listPax8Products, type Pax8ProductOption } from '../../lib/api/pax8Orders';

vi.mock('../../lib/api/pax8Orders', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/api/pax8Orders')>(),
  listPax8Products: vi.fn(),
}));

const TOTAL = 230;
const product = (n: number): Pax8ProductOption => ({
  pax8ProductId: `p-${n}`, catalogItemId: `c-${n}`, catalogName: `Product ${n}`, catalogSku: null, catalogDescription: null,
  productName: null, vendorSkuId: null, billingFrequency: null, commitmentTermMonths: null,
});
const answer = (data: Pax8ProductOption[], total = data.length) => new Response(JSON.stringify({ data, pagination: { total } }));
const pageOf = (page = 1) => answer(
  Array.from({ length: Math.min(50, TOTAL - (page - 1) * 50) }, (_, n) => product((page - 1) * 50 + n)), TOTAL);

const id = 'pax8-product-picker';
const option = (n: number) => screen.queryByTestId(`${id}-option-p-${n}`);
const type = (value: string) => fireEvent.change(screen.getByTestId(`${id}-search`), { target: { value } });
const queries = () => vi.mocked(listPax8Products).mock.calls.map(([query]) => query);

function open(value: Pax8ProductOption | null = null) {
  const onChange = vi.fn();
  render(<Pax8ProductPicker value={value} onChange={onChange} />);
  fireEvent.click(screen.getByTestId(`${id}-trigger`));
  return onChange;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listPax8Products).mockImplementation(async (query) => pageOf(query?.page));
});

describe('Pax8ProductPicker', () => {
  it('reads one page, says that there are more, and adds the next one', async () => {
    const onChange = open();
    await waitFor(() => expect(option(49)).not.toBeNull());
    expect(queries()).toEqual([{ page: 1, limit: 50 }]);
    expect(screen.getByTestId(`${id}-note`)).toHaveTextContent('Showing the first 50 matches');
    fireEvent.click(screen.getByTestId(`${id}-more`));
    await waitFor(() => expect(option(99)).not.toBeNull());
    expect(option(0)).not.toBeNull();
    fireEvent.click(option(99)!);
    expect(onChange).toHaveBeenCalledWith(product(99));
  });

  it('offers nothing more on the last page', async () => {
    vi.mocked(listPax8Products).mockImplementation(async () => answer([product(1)]));
    open();
    await waitFor(() => expect(option(1)).not.toBeNull());
    expect(screen.queryByTestId(`${id}-more`)).toBeNull();
    expect(screen.queryByTestId(`${id}-note`)).toBeNull();
  });

  it('searches on the server from page one, after the last key', async () => {
    open();
    await waitFor(() => expect(option(0)).not.toBeNull());
    fireEvent.click(screen.getByTestId(`${id}-more`));
    await waitFor(() => expect(option(50)).not.toBeNull());
    vi.mocked(listPax8Products).mockImplementation(async () => answer([product(200)]));
    type('5');
    type('50%_a');
    // What another text found is gone at once, so that Enter cannot pick it.
    expect(option(0)).toBeNull();
    await waitFor(() => expect(option(200)).not.toBeNull());
    expect(queries().slice(2)).toEqual([{ search: '50%_a', page: 1, limit: 50 }]);
  });

  it('says that nothing matches', async () => {
    vi.mocked(listPax8Products).mockImplementation(async () => answer([]));
    open();
    type('nothing');
    await waitFor(() => expect(screen.getByTestId(`${id}-note`)).toHaveTextContent('No matching catalog items.'));
  });

  it('keeps the products that are shown when the next page cannot be read, and offers it again', async () => {
    let fail = true;
    vi.mocked(listPax8Products).mockImplementation(async (query) => (fail && query?.page === 2
      ? new Response('{}', { status: 500 }) : pageOf(query?.page)));
    open();
    await waitFor(() => expect(option(0)).not.toBeNull());
    fireEvent.click(screen.getByTestId(`${id}-more`));
    await waitFor(() => expect(screen.getByTestId(`${id}-note`)).toHaveTextContent('The next products could not be loaded.'));
    expect(option(0)).not.toBeNull();
    fail = false;
    fireEvent.click(screen.getByTestId(`${id}-retry`));
    await waitFor(() => expect(option(50)).not.toBeNull());
    expect(option(0)).not.toBeNull();
  });

  it('says that the search failed, and tries again', async () => {
    vi.mocked(listPax8Products).mockRejectedValueOnce(new TypeError('offline'));
    open();
    fireEvent.click(await screen.findByTestId(`${id}-retry`));
    await waitFor(() => expect(option(0)).not.toBeNull());
    expect(screen.queryByTestId(`${id}-retry`)).toBeNull();
  });

  it('does not let a late answer replace a newer one', async () => {
    const waiting = new Map<string, (response: Response) => void>();
    open();
    await waitFor(() => expect(option(0)).not.toBeNull());
    vi.mocked(listPax8Products).mockImplementation((query) => new Promise((resolve) => {
      waiting.set(`${query?.search ?? ''}:${query?.page}`, resolve);
    }));
    fireEvent.click(screen.getByTestId(`${id}-more`));
    type('old');
    await waitFor(() => expect(waiting.has('old:1')).toBe(true));
    type('new');
    await waitFor(() => expect(waiting.has('new:1')).toBe(true));
    await act(async () => { waiting.get('new:1')!(answer([product(7)])); });
    await act(async () => { waiting.get('old:1')!(answer([product(8)])); waiting.get(':2')!(pageOf(2)); });
    expect(option(7)).not.toBeNull();
    expect(option(8)).toBeNull();
    expect(option(50)).toBeNull();
  });

  it('opens on the present choice, so that Enter does not take it away', async () => {
    for (const chosen of [product(229), product(3)]) {
      const onChange = open(chosen);
      await waitFor(() => expect(option(0)).not.toBeNull());
      fireEvent.keyDown(screen.getByTestId(`${id}-search`), { key: 'Enter' });
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByTestId(`${id}-trigger`)).toHaveTextContent(chosen.catalogName);
      cleanup();
    }
  });

  it('shows the name of a choice that is not among the products read', async () => {
    const onChange = open(product(229));
    await waitFor(() => expect(option(0)).not.toBeNull());
    expect(screen.getByTestId(`${id}-trigger`)).toHaveTextContent('Product 229');
    fireEvent.click(option(229)!);
    expect(onChange).not.toHaveBeenCalled();
  });
});
