import { i18n, loadLocale } from '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ForgotPasswordForm from './ForgotPasswordForm';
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

afterEach(async () => { await i18n.changeLanguage('en'); });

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

describe('while the fields are filled in', () => {
  const newPassword = () => screen.getByLabelText('New password');
  const confirmation = () => screen.getByLabelText('Confirm password');

  it('names the rule when the field is left, and not before', async () => {
    const user = userEvent.setup();
    render(<ResetPasswordForm />);
    await user.type(newPassword(), 'password');
    expect(newPassword()).not.toHaveAttribute('aria-invalid');
    await user.tab();
    await waitFor(() => expect(newPassword()).toHaveAccessibleDescription(RULE));
    // The focus has moved on, so the message is read out.
    expect(screen.getByText(RULE).closest('[role="alert"]')).not.toBeNull();
  });

  it('takes the rule away as soon as it is met', async () => {
    const user = userEvent.setup();
    render(<ResetPasswordForm />);
    await user.type(newPassword(), 'password');
    await user.tab();
    await screen.findByText(RULE);
    await user.type(newPassword(), 'A1');
    await waitFor(() => expect(screen.queryByText(RULE)).toBeNull());
    expect(newPassword()).toHaveFocus();
  });

  it('a press on the way back does not count as leaving the field: a message would push the link from under the pointer', async () => {
    const user = userEvent.setup();
    render(<ResetPasswordForm />);
    await user.type(newPassword(), 'password');
    await user.pointer({ keys: '[MouseLeft>]', target: screen.getByRole('link') });
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.queryByText(RULE)).toBeNull();
  });

  it('a first password that is made equal to the second takes "do not match" away', async () => {
    const user = userEvent.setup();
    render(<ResetPasswordForm />);
    await user.type(newPassword(), 'Password');
    await user.type(confirmation(), 'Password1');
    await user.click(newPassword());
    await screen.findByText('Passwords do not match');
    await user.type(newPassword(), '1');
    await waitFor(() => expect(screen.queryByText('Passwords do not match')).toBeNull());
  });
});

it.each([
  ['en', 'Back to sign in'],
  ['de-DE', 'Zurück zur Anmeldung'],
  ['es-419', 'Volver para iniciar sesión'],
  ['fr-FR', 'Retour à la connexion'],
  ['fr-CA', 'Retour à l’ouverture de session'],
  ['it-IT', "Torna all'accesso"],
  ['pt-BR', 'Voltar para entrar'],
  ['tr-TR', 'Oturum açmaya geri dön'],
] as const)('the link back is one whole sentence in %s', async (locale, sentence) => {
  await loadLocale(locale);
  await i18n.changeLanguage(locale);
  render(<ResetPasswordForm />);
  expect(screen.getByRole('link').textContent).toBe(sentence);
  expect(screen.getByRole('link').parentElement?.textContent).toBe(sentence);
});

describe('the button that waits', () => {
  const password = () => fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'Password1' } });
  it.each([
    ['ResetPasswordForm', ResetPasswordForm, () => { password(); fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'Password1' } }); }],
    ['ForgotPasswordForm', ForgotPasswordForm, () => fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'tech@example.com' } })],
  ] as const)('%s sends once and keeps the focus', async (_name, Form, fill) => {
    let answer: () => void = () => {};
    const onSubmit = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    const { container } = render(<Form onSubmit={onSubmit} />);
    fill();
    const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { fireEvent.click(button); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
    await act(async () => answer());
    expect(button).not.toHaveAttribute('aria-disabled');
  });
});
