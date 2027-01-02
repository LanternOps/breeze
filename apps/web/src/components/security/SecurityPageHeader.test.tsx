import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import SecurityPageHeader from './SecurityPageHeader';

it('Refresh keeps the focus while it reads, and a second press does nothing', async () => {
  const user = userEvent.setup();
  const onRefresh = vi.fn();
  const { rerender } = render(<SecurityPageHeader title="Firewall" loading={false} onRefresh={onRefresh} />);
  const refresh = screen.getByRole('button', { name: 'Refresh' });
  expect(refresh).not.toHaveAttribute('aria-disabled');
  expect(refresh).not.toHaveAttribute('aria-busy');
  refresh.focus();
  await user.keyboard('{Enter}');
  expect(onRefresh).toHaveBeenCalledTimes(1);

  rerender(<SecurityPageHeader title="Firewall" loading onRefresh={onRefresh} />);
  expect(refresh).toHaveFocus();
  expect(refresh).toBeEnabled();
  expect(refresh).toHaveAttribute('aria-disabled', 'true');
  expect(refresh).toHaveAttribute('aria-busy', 'true');
  await user.keyboard('{Enter}');
  await user.click(refresh);
  expect(onRefresh).toHaveBeenCalledTimes(1);

  rerender(<SecurityPageHeader title="Firewall" loading={false} onRefresh={onRefresh} />);
  expect(refresh).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(onRefresh).toHaveBeenCalledTimes(2);
});
