import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { i18n, loadLocale } from '@/lib/i18n';
import ChangePasswordForm from './ChangePasswordForm';

describe('ChangePasswordForm', () => {
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  it('uses the localized default submit label', async () => {
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');

    render(<ChangePasswordForm />);

    expect(screen.getByRole('button', { name: 'Alterar a senha' })).toBeInTheDocument();
  });

  const fill = (current: string, next: string) => {
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: current } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: next } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: next } });
  };
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
  const RULE = 'Use 8 to 128 characters, with a lowercase letter, an uppercase letter and a number.';

  it('names the whole rule before anything is typed', () => {
    render(<ChangePasswordForm />);
    expect(screen.getByLabelText('New password')).toHaveAccessibleDescription(RULE);
  });

  it.each(['Abcdefgh!', 'abcdefg1!', 'ABCDEFG1!'])('does not call a password good that the server refuses (%s)', async (password) => {
    const onSubmit = vi.fn();
    render(<ChangePasswordForm onSubmit={onSubmit} />);
    fill('Old-pass-1', password);
    expect(screen.queryByText('Good')).toBeNull();
    expect(screen.getByText('Weak')).toBeInTheDocument();
    submit();
    await waitFor(() => expect(screen.getByLabelText('New password')).toHaveAttribute('aria-invalid', 'true'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps what was typed when the change was refused, and clears it when it worked', async () => {
    const onSubmit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<ChangePasswordForm onSubmit={onSubmit} />);
    fill('Mistyped-1', 'New-pass-22');
    submit();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Change password' })).toBeEnabled());
    expect(screen.getByLabelText('New password')).toHaveValue('New-pass-22');
    expect(screen.getByLabelText('Confirm new password')).toHaveValue('New-pass-22');
    submit();
    await waitFor(() => expect(screen.getByLabelText('New password')).toHaveValue(''));
  });

  it('says before the change that it signs the person out everywhere', () => {
    render(<ChangePasswordForm />);
    expect(screen.getByText('Changing your password signs you out everywhere, here too, and closes your live remote sessions.')).toBeInTheDocument();
  });

  it('says each missing field, ties the reason to it, and puts the person into the first', async () => {
    const user = userEvent.setup();
    render(<ChangePasswordForm onSubmit={vi.fn()} />);
    screen.getByRole('button', { name: 'Change password' }).focus();
    await user.keyboard('{Enter}');
    const current = screen.getByLabelText('Current password');
    await waitFor(() => expect(current).toHaveFocus());
    expect(current).toBeInvalid();
    expect(current).toHaveAccessibleDescription('Current password is required');
    expect(screen.getByLabelText('New password')).toHaveAccessibleDescription(`${RULE} ${RULE}`);
    expect(screen.getByLabelText('Confirm new password')).toBeInvalid();
    expect(screen.getByLabelText('Confirm new password')).toHaveAccessibleDescription('Confirm your new password');
    expect(screen.getAllByRole('alert').map((el) => el.textContent)).toContain('Current password is required');
  });

  it('says the answer in regions that were there before, sends once, and keeps the focus on the button', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn(() => new Promise<boolean>(() => {}));
    const { rerender } = render(<ChangePasswordForm onSubmit={onSubmit} loading={false} />);
    const alerts = screen.getAllByRole('alert');
    const status = screen.getByRole('status');
    fill('Old-pass-1', 'New-pass-22');
    const button = screen.getByRole('button', { name: 'Change password' });
    button.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    rerender(<ChangePasswordForm onSubmit={onSubmit} loading />);
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
    rerender(<ChangePasswordForm onSubmit={onSubmit} loading={false} errorMessage="Current password is wrong" />);
    expect(alerts.some((el) => el.textContent === 'Current password is wrong')).toBe(true);
    rerender(<ChangePasswordForm onSubmit={onSubmit} loading={false} successMessage="Password changed" />);
    expect(status).toHaveTextContent('Password changed');
  });
});
