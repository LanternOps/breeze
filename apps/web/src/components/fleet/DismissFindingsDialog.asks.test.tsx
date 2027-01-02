import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import DismissFindingsDialog from './DismissFindingsDialog';

it('asks before the reason is lost, stays while it is sent, and keeps it after a refusal', async () => {
  const onClose = vi.fn();
  const view = (running: boolean) => <DismissFindingsDialog count={2} gone={0} severalOrganizations={false} running={running} onConfirm={() => {}} onClose={onClose} />;
  const { rerender } = render(view(false));
  const win = { named: /^Dismiss/, onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
  const note = screen.getByTestId('findings-dismiss-note');
  expectClosesFreely(win);
  fireEvent.change(note, { target: { value: 'Known noise' } });
  rerender(view(true));
  expectStays(win);
  rerender(view(false));
  expect(note).toHaveValue('Known noise');
  await expectAsks(win);
  // It stands under the amber "Discard?": no icon, the normal main button.
  expect(screen.getByTestId('findings-dismiss-confirm')).toHaveClass('bg-primary');
  expect(screen.getByRole('dialog', { name: win.named }).querySelector('svg')).toBeNull();
});
