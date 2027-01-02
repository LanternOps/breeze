import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { FieldSelector } from './FieldSelector';

vi.mock('../../lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn(() => true) }));

const field = (key: string, category: string, extra: Partial<FilterFieldDefinition> = {}): FilterFieldDefinition => ({
  key,
  label: key,
  category,
  type: 'string',
  operators: ['contains'],
  ...extra,
});

async function open(fields: FilterFieldDefinition[]) {
  const onChange = vi.fn();
  const { container } = render(<FieldSelector value="" onChange={onChange} fields={fields} />);
  await userEvent.click(screen.getByRole('button'));
  const headings = () => [...container.querySelectorAll('.text-xs.font-semibold')].map((el) => el.textContent);
  return { onChange, headings };
}

describe('FieldSelector', () => {
  it('labels a category from the definition', async () => {
    const { headings } = await open([
      field('subject', 'ticket', { categoryLabel: 'Ticket' }),
      field('hostname', 'core', { categoryLabel: 'Endpoint' }),
      field('ram', 'hardware'),
    ]);
    // Known categories keep their order; a definition's own label wins over the built-in one.
    expect(headings()).toEqual(['Endpoint', 'Hardware', 'Ticket']);
  });

  it('offers a category it does not know', async () => {
    const { onChange, headings } = await open([field('requester', 'people'), field('hostname', 'core')]);
    expect(headings()).toEqual(['Device', 'people']);
    await userEvent.click(screen.getByText('requester'));
    expect(onChange).toHaveBeenCalledWith('requester');
  });
});

describe('FieldSelector: names', () => {
  it('names the search', async () => {
    await open([field('hostname', 'core')]);
    expect(screen.getByRole('textbox', { name: 'Search fields…' })).toHaveFocus();
  });
});

describe('FieldSelector on a phone', () => {
  it('the list is no wider than the window leaves room for, and is brought into view once when it opens', async () => {
    vi.mocked(scrollWithinNearest).mockClear();
    // jsdom has no layout: everything reaches under the foot of the window.
    const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ bottom: window.innerHeight + 1 } as DOMRect);
    await open([field('hostname', 'core'), field('status', 'core')]);
    const search = screen.getByRole('textbox', { name: 'Search fields…' });
    const list = search.closest('.absolute.z-50') as HTMLElement;
    expect(list).toHaveClass('w-72', 'max-w-[calc(100vw-6rem)]');
    expect(vi.mocked(scrollWithinNearest).mock.calls.map(([el]) => el)).toEqual([list]);
    await userEvent.type(search, 'host');
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    layout.mockRestore();
  });

  it('a list that is in view moves nothing', async () => {
    vi.mocked(scrollWithinNearest).mockClear();
    await open([field('hostname', 'core')]);
    expect(scrollWithinNearest).not.toHaveBeenCalled();
  });
});
