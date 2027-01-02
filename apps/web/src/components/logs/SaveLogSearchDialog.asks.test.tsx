import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import { SaveLogSearchDialog } from './SaveLogSearchDialog';

it('asks before the name is lost, stays while it saves, and asks nothing once it is saved', async () => {
  const onClose = vi.fn();
  let answer!: (saved: boolean) => void;
  render(<SaveLogSearchDialog onClose={onClose} onSave={() => new Promise((r) => { answer = r; })} />);
  const win = { named: 'Save this search', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
  expectClosesFreely(win);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Failed logins' } });
  await expectAsks(win);
  fireEvent.click(screen.getByTestId('log-search-save-confirm'));
  expectStays(win);
  await act(async () => answer(false));
  expect(screen.getByLabelText('Name')).toHaveValue('Failed logins');
  fireEvent.click(screen.getByTestId('log-search-save-confirm'));
  await act(async () => answer(true));
  expect(onClose).toHaveBeenCalledOnce();
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
});
