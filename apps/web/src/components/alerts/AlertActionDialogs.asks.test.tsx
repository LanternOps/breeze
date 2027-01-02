import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import AlertActionDialogs from './AlertActionDialogs';

const cancelResolve = vi.fn();
const alert = { id: 'a1', title: 'Disk full', status: 'active' };
const show = (sending = false) => (
  <AlertActionDialogs actions={{
    suppressTarget: null, cancelSuppress: vi.fn(), confirmSuppress: vi.fn(), dismissTarget: null, cancelDismiss: vi.fn(), confirmDismiss: vi.fn(),
    resolveTarget: alert, cancelResolve, resolve: vi.fn(), submittingIds: new Set(sending ? ['a1'] : []),
  }} />
);
const win = { named: 'Resolve this alert?', onClose: cancelResolve, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };

it('Resolve asks before a typed note is lost, and stays on the way', async () => {
  const view = render(show());
  expectClosesFreely(win);
  fireEvent.change(screen.getByTestId('alert-resolve-note'), { target: { value: 'Moved the logs to another volume.' } });
  view.rerender(show(true));
  expectStays(win);
  view.rerender(show());
  expect(screen.getByTestId('alert-resolve-note')).toHaveValue('Moved the logs to another volume.');
  await expectAsks(win);
});
