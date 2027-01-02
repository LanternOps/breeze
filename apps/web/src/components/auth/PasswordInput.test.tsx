import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import PasswordInput from './PasswordInput';

it('is reached with Tab and shows the password without leaving the button', async () => {
  const user = userEvent.setup();
  render(<PasswordInput aria-label="New password" />);
  await user.tab();
  await user.keyboard('Secret1x');
  await user.tab();
  const eye = screen.getByRole('button', { name: 'Show password' });
  expect(eye).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByLabelText('New password')).toHaveAttribute('type', 'text');
  expect(screen.getByRole('button', { name: 'Hide password' })).toHaveFocus();
});
