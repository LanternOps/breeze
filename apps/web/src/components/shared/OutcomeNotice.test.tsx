import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { NoticeState } from '../../hooks/useOutcomeCheck';
import OutcomeNotice, { heldBy } from './OutcomeNotice';

const page = (state: NoticeState | null) => (
  <>
    {state && (
      <OutcomeNotice id="n" state={state} message="No answer came back." lines={{ absent: 'Not in the list yet.' }}
        onRetry={vi.fn()} returnFocus={() => screen.getByText('Save').focus()} testId="n" />
    )}
    <button type="button" {...heldBy({ waiting: state !== null && state !== 'open' }, 'n')}>Save</button>
  </>
);
const retry = () => screen.getByRole('button', { name: 'Retry' });

it('Retry is one button for every state, so the focus stays on it, and it waits while it reads', () => {
  const { rerender } = render(page('checking'));
  const button = retry();
  button.focus();
  expect(button).toHaveAttribute('aria-disabled', 'true');
  for (const state of ['unread', 'retrying', 'absent'] as const) {
    rerender(page(state));
    expect(retry()).toBe(button);
    expect(button).toHaveFocus();
  }
  expect(button).not.toHaveAttribute('aria-disabled');
  expect(screen.getByTestId('n')).toHaveTextContent('Not in the list yet.');
});

it.each(['open', null] as const)('Retry goes with the focus on it (%s): the person goes on where the page says', (next) => {
  const { rerender } = render(page('unread'));
  retry().focus();
  rerender(page(next));
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(screen.getByText('Save')).toHaveFocus();
});
