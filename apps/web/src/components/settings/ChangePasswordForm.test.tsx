import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
});
