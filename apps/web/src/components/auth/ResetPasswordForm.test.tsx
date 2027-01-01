import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ResetPasswordForm from './ResetPasswordForm';

const RULE = 'Use 8 to 128 characters, with a lowercase letter, an uppercase letter and a number.';
function send(password: string, confirmation = password) {
  const onSubmit = vi.fn();
  render(<ResetPasswordForm onSubmit={onSubmit} />);
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: password } });
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: confirmation } });
  fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
  return onSubmit;
}

describe('ResetPasswordForm (reset and invitation)', () => {
  it.each(['password1!', 'PASSWORD1!', 'Password!', 'Pass1', `Aa1${'x'.repeat(126)}`])('says at the field why "%s" is refused, and sends nothing', async (password) => {
    const onSubmit = send(password);
    await waitFor(() => expect(screen.getByLabelText('New password')).toHaveAccessibleDescription(RULE));
    expect(screen.getByLabelText('Confirm password')).not.toHaveAttribute('aria-invalid');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('sends a password that the server takes', async () => {
    const onSubmit = send('Password1');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ password: 'Password1', confirmPassword: 'Password1' }));
  });

  it('says that the two passwords differ', async () => {
    const onSubmit = send('Password1', 'Pass');
    expect(await screen.findByText('Passwords do not match')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
