import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../../stores/auth')>()),
  fetchWithAuth,
}));

import InlineEntityPicker from './InlineEntityPicker';

const items = [{ id: 'a', name: 'Clean up' }, { id: 'b', name: 'Restart' }];

it('searches the rows of its host without a read of its own, and Escape returns to the field', () => {
  const onChange = vi.fn();
  render(<InlineEntityPicker testId="pick" label="Script" placeholder="Select" items={items} value="b" onChange={onChange} />);
  const field = screen.getByRole('button', { name: 'Script Restart' });
  expect(screen.getByRole('button', { name: 'Script: Clear' })).toBeInTheDocument();
  fireEvent.click(field);
  const search = screen.getByRole('textbox');
  fireEvent.change(search, { target: { value: 'clean' } });
  expect(document.querySelectorAll('[data-picker-row]')).toHaveLength(1);
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(field).toHaveFocus();
  fireEvent.click(field);
  fireEvent.click(document.querySelector('[data-picker-row]')!);
  expect(onChange).toHaveBeenCalledWith('a');
  expect(fetchWithAuth).not.toHaveBeenCalled();
});

it('names a choice that the rows do not hold as its host says', () => {
  render(<InlineEntityPicker label="Script" placeholder="Select" items={items} value="z" unlistedLabel="Old one (not in the list)" onChange={() => {}} />);
  expect(screen.getByRole('button', { name: 'Script Old one (not in the list)' })).toBeInTheDocument();
});
