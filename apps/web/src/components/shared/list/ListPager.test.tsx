import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ListPager, lastPage, pageItems } from './ListPager';

describe('pageItems', () => {
  it('collapses gaps of two or more pages and keeps a one-page gap', () => {
    expect(pageItems(1, 1)).toEqual([1]);
    expect(pageItems(5, 10)).toEqual([1, 'ellipsis', 4, 5, 6, 'ellipsis', 10]);
    expect(pageItems(2, 10)).toEqual([1, 2, 3, 'ellipsis', 10]);
    expect(pageItems(1, 3)).toEqual([1, 2, 3]);
    expect(pageItems(4, 10)).toEqual([1, 2, 3, 4, 5, 'ellipsis', 10]);
    expect(pageItems(10, 10)).toEqual([1, 'ellipsis', 9, 10]);
  });
});

describe('lastPage', () => {
  it('is at least 1', () => {
    expect(lastPage(0, 50)).toBe(1);
    expect(lastPage(3214, 50)).toBe(65);
    expect(lastPage(100, 50)).toBe(2);
  });
});

function setup(over: Partial<React.ComponentProps<typeof ListPager>> = {}) {
  const props = {
    page: 1,
    pageSize: 50 as const,
    total: 3214 as number | null,
    pageRowCount: 50,
    onPageChange: vi.fn(),
    onPageSizeChange: vi.fn(),
    testId: 'p',
    ...over,
  };
  render(<ListPager {...props} />);
  return props;
}

describe('ListPager', () => {
  it('shows the range', () => {
    setup();
    expect(screen.getByTestId('p-range')).toHaveTextContent('1–50 of 3,214');
    expect(screen.getByRole('navigation').querySelector('.print\\:hidden button')).not.toBeNull();
    expect(screen.getByTestId('p-range').closest('.print\\:hidden')).toBeNull();
  });

  it('shows the second page range and clamps the last page to the total', () => {
    setup({ page: 2 });
    expect(screen.getByTestId('p-range')).toHaveTextContent('51–100 of 3,214');
  });

  // jsdom has no layout; the widest state (first, 1, …, 4 5 6, …, last) is about 450 px wide in one row.
  it('lets its buttons wrap, so that the widest state fits a phone', () => {
    setup({ page: 5, pageSize: 50, total: 1000 });
    expect(screen.getByTestId('p-first').parentElement).toHaveClass('flex-wrap');
  });

  it('last page ends at the total', () => {
    setup({ page: 65, pageRowCount: 14 });
    expect(screen.getByTestId('p-range')).toHaveTextContent('3,201–3,214 of 3,214');
  });

  it('disables first/prev on page 1 and next/last on the last page', () => {
    setup();
    expect(screen.getByTestId('p-first')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('p-prev')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('p-next')).not.toHaveAttribute('aria-disabled');
  });

  it('disables next/last on the last page', () => {
    setup({ page: 65 });
    expect(screen.getByTestId('p-next')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('p-last')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('p-first')).not.toHaveAttribute('aria-disabled');
  });

  it('renders numbered pages with ellipses and marks the current one', () => {
    setup({ page: 5, total: 500 });
    expect(screen.getByTestId('p-page-5')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('p-page-4')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('p-page-1')).toBeInTheDocument();
    expect(screen.getByTestId('p-page-10')).toBeInTheDocument();
    expect(screen.queryByTestId('p-page-2')).toBeNull();
    expect(screen.getAllByText('…')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Page 4' })).toBeInTheDocument();
  });

  it('calls onPageChange for numbers, next, prev, first and last', () => {
    const props = setup({ page: 5, total: 500 });
    fireEvent.click(screen.getByTestId('p-page-6'));
    expect(props.onPageChange).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByTestId('p-next'));
    expect(props.onPageChange).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByTestId('p-prev'));
    expect(props.onPageChange).toHaveBeenLastCalledWith(4);
    fireEvent.click(screen.getByTestId('p-first'));
    expect(props.onPageChange).toHaveBeenLastCalledWith(1);
    fireEvent.click(screen.getByTestId('p-last'));
    expect(props.onPageChange).toHaveBeenLastCalledWith(10);
  });

  it('lists the page sizes and reports a number', () => {
    const props = setup();
    const select = screen.getByTestId('p-size') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['10', '25', '50', '100', '200']);
    expect(select.value).toBe('50');
    expect(screen.getByLabelText('Rows per page')).toBe(select);
    fireEvent.change(select, { target: { value: '100' } });
    expect(props.onPageSizeChange).toHaveBeenCalledWith(100);
  });

  it('moves to the last page once when past the end', () => {
    const props = setup({ page: 9, total: 120, pageRowCount: 0 });
    expect(props.onPageChange).toHaveBeenCalledTimes(1);
    expect(props.onPageChange).toHaveBeenCalledWith(3);
  });

  it('does not call onPageChange when in range', () => {
    const props = setup({ page: 3, total: 120 });
    expect(props.onPageChange).not.toHaveBeenCalled();
  });

  it('unknown total: page label, no page numbers or last button', () => {
    setup({ page: 3, total: null, pageRowCount: 20 });
    expect(screen.getByTestId('p-range')).toHaveTextContent('Page 3');
    expect(screen.queryByTestId('p-last')).toBeNull();
    expect(screen.queryByTestId('p-page-3')).toBeNull();
    expect(screen.getByTestId('p-next')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('p-prev')).not.toHaveAttribute('aria-disabled');
  });

  it('unknown total: next enabled on a full page', () => {
    setup({ page: 3, total: null, pageRowCount: 50 });
    expect(screen.getByTestId('p-next')).not.toHaveAttribute('aria-disabled');
  });

  it('total 0: no range, everything disabled', () => {
    setup({ total: 0, pageRowCount: 0 });
    expect(screen.queryByTestId('p-range')).toBeNull();
    for (const id of ['p-first', 'p-prev', 'p-next', 'p-last']) expect(screen.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
  });

  describe('a button that leads nowhere keeps the focus', () => {
    const props = { pageSize: 50 as const, total: 120, pageRowCount: 50, onPageSizeChange: vi.fn(), testId: 'p' };

    it('Next on the page before the last: the focus stays, and a second press does nothing', async () => {
      const user = userEvent.setup();
      const onPageChange = vi.fn();
      const { rerender } = render(<ListPager {...props} page={2} onPageChange={onPageChange} />);
      const next = screen.getByTestId('p-next');
      next.focus();
      await user.keyboard('{Enter}');
      expect(onPageChange.mock.calls).toEqual([[3]]);
      rerender(<ListPager {...props} page={3} onPageChange={onPageChange} />);
      expect(next).toHaveFocus();
      expect(next).toBeEnabled();
      expect(next).toHaveAttribute('aria-disabled', 'true');
      await user.keyboard('{Enter}');
      await user.click(next);
      await user.click(screen.getByTestId('p-last'));
      expect(onPageChange).toHaveBeenCalledTimes(1);
    });

    it('Previous back to the first page', async () => {
      const user = userEvent.setup();
      const onPageChange = vi.fn();
      const { rerender } = render(<ListPager {...props} page={2} onPageChange={onPageChange} />);
      const prev = screen.getByTestId('p-prev');
      prev.focus();
      await user.keyboard('{Enter}');
      rerender(<ListPager {...props} page={1} onPageChange={onPageChange} />);
      expect(prev).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(onPageChange.mock.calls).toEqual([[1]]);
    });

    it('while a page is read no button does anything', async () => {
      const user = userEvent.setup();
      const onPageChange = vi.fn();
      render(<ListPager {...props} page={2} busy onPageChange={onPageChange} />);
      for (const id of ['p-first', 'p-prev', 'p-page-1', 'p-next', 'p-last']) {
        expect(screen.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
        await user.click(screen.getByTestId(id));
      }
      expect(onPageChange).not.toHaveBeenCalled();
    });
  });

  it('the rows shown are in a status region that stays over a change of page, an empty list included', () => {
    const props = { pageSize: 50 as const, pageRowCount: 50, onPageChange: vi.fn(), onPageSizeChange: vi.fn(), testId: 'p' };
    const { rerender } = render(<ListPager {...props} page={1} total={0} pageRowCount={0} />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    rerender(<ListPager {...props} page={1} total={120} />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent('1–50 of 120');
    rerender(<ListPager {...props} page={2} total={120} />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent('51–100 of 120');
  });
});
