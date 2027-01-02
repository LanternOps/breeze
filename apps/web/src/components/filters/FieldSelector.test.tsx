import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';
import { FieldSelector } from './FieldSelector';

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
