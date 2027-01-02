import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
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

it('leaves the focus in the field when the eye is pressed with the mouse', async () => {
  const user = userEvent.setup();
  const onBlur = vi.fn();
  render(<PasswordInput aria-label="New password" onBlur={onBlur} />);
  const field = screen.getByLabelText('New password');
  await user.type(field, 'secret');
  await user.click(screen.getByRole('button', { name: 'Show password' }));
  expect(field).toHaveAttribute('type', 'text');
  expect(onBlur).not.toHaveBeenCalled();
  expect(field).toHaveFocus();
});
