import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const api = vi.hoisted(() => ({ forgot: vi.fn(), reset: vi.fn(), verify: vi.fn(), register: vi.fn(), login: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  apiForgotPassword: api.forgot,
  apiResetPassword: api.reset,
  apiVerifyEmail: api.verify,
  apiRegisterPartner: api.register,
  restoreAccessTokenFromCookieDetailed: vi.fn(),
  useAuthStore: Object.assign(
    (pick: (s: unknown) => unknown) => pick({ isAuthenticated: false, login: api.login }),
    { getState: () => ({ logout: vi.fn() }) },
  ),
}));
vi.mock('../../stores/featuresStore', () => ({ useRegistrationGate: () => ({ enabled: true, loaded: true }) }));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => {}) }));
vi.mock('../../lib/signupOffer', () => ({ fetchSignupOffer: vi.fn(async () => null), formatCents: vi.fn() }));

import ForgotPasswordPage from './ForgotPasswordPage';
import PartnerRegisterPage from './PartnerRegisterPage';
import ResetPasswordPage from './ResetPasswordPage';
import VerifyEmailPage from './VerifyEmailPage';

const heading = (name: string) => screen.findByRole('heading', { name });

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState({}, '', '/?token=tok');
});

describe('the result takes the place of the form and the focus', () => {
  it('a reset link was asked for', async () => {
    api.forgot.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<ForgotPasswordPage />);
    await user.keyboard('tech@example.com{Enter}');
    const title = await heading('Check your email');
    expect(title).toHaveFocus();
    expect(title).toHaveAccessibleDescription('If an account exists with that email, we have sent a password reset link.');
    await user.tab();
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveFocus();
  });

  it('a new password was set', async () => {
    api.reset.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<ResetPasswordPage />);
    await user.click(await screen.findByLabelText('New password'));
    await user.keyboard('Abcdefg1{Tab}{Tab}Abcdefg1{Enter}');
    expect(await heading('Password reset successful')).toHaveFocus();
  });

  it('the reset link was dead', async () => {
    api.reset.mockResolvedValue({ success: false, linkInvalid: true });
    const user = userEvent.setup();
    render(<ResetPasswordPage />);
    await user.click(await screen.findByLabelText('New password'));
    await user.keyboard('Abcdefg1{Tab}{Tab}Abcdefg1{Enter}');
    expect(await heading("This link doesn't work")).toHaveFocus();
  });

  it.each([
    [{ success: true }, 'Email verified'],
    [{ success: false, error: 'x' }, 'This link has expired'],
    [{ success: false, error: 'Network error' }, 'We couldn’t reach Breeze'],
    [{ success: false, status: 'sign_in' }, 'This address already has an account'],
    [{ success: true, user: { id: 'u' }, tokens: {} }, 'Account created'],
  ])('an address was confirmed: %j', async (answer, title) => {
    api.verify.mockResolvedValue(answer);
    const user = userEvent.setup();
    render(<VerifyEmailPage />);
    (await screen.findByRole('button', { name: 'Confirm my email' })).focus();
    await user.keyboard('{Enter}');
    expect(await heading(title)).toHaveFocus();
    expect(api.verify).toHaveBeenCalledTimes(1);
  });

  it('asks for the sign-up password in the field, and says there why it was refused', async () => {
    api.verify.mockResolvedValue({ success: false, status: 'password_required' });
    const user = userEvent.setup();
    render(<VerifyEmailPage />);
    (await screen.findByRole('button', { name: 'Confirm my email' })).focus();
    await user.keyboard('{Enter}');
    const field = await screen.findByLabelText('Signup password');
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription(/Enter the password you chose/);
    await user.keyboard('wrong-one');
    await user.tab();
    await user.keyboard('{Enter}');
    const again = await screen.findByLabelText('Signup password');
    expect(again).toHaveFocus();
    expect(again).toBeInvalid();
    expect(again).toHaveAccessibleDescription(/was not accepted/);
  });
});

describe('sign-up', () => {
  const fill = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(await screen.findByTestId('register-company-name'), 'Example IT');
    await user.type(screen.getByTestId('register-name'), 'Test Person');
    await user.type(screen.getByTestId('register-email'), 'tech@example.com');
    await user.type(screen.getByTestId('register-password'), 'Abcdefg1');
    await user.type(screen.getByTestId('register-confirm-password'), 'Abcdefg1');
    await user.click(screen.getByTestId('register-accept-terms'));
    screen.getByTestId('register-submit').focus();
  };

  it('"Check your email" takes the focus', async () => {
    api.register.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<PartnerRegisterPage />);
    await fill(user);
    await user.keyboard('{Enter}');
    expect(await heading('Check your email')).toHaveFocus();
  });

  it('says a refusal and keeps the focus on the button', async () => {
    api.register.mockResolvedValue({ success: false, error: 'Use a work address' });
    const user = userEvent.setup();
    render(<PartnerRegisterPage />);
    await fill(user);
    await user.keyboard('{Enter}');
    await screen.findByText('Use a work address');
    expect(screen.getAllByRole('alert').some((el) => el.textContent === 'Use a work address')).toBe(true);
    expect(screen.getByTestId('register-submit')).toHaveFocus();
  });

  it('puts the person into the first wrong field and says what is wrong, for every field', async () => {
    const user = userEvent.setup();
    render(<PartnerRegisterPage />);
    (await screen.findByTestId('register-submit')).focus();
    await user.keyboard('{Enter}');
    const company = screen.getByTestId('register-company-name');
    await vi.waitFor(() => expect(company).toHaveFocus());
    expect(company).toHaveAccessibleDescription('Company name must be at least 2 characters');
    expect(screen.getByTestId('register-name')).toHaveAccessibleDescription('Name must be at least 2 characters');
    expect(screen.getByTestId('register-email')).toHaveAccessibleDescription('Enter a valid email address');
    expect(screen.getByTestId('register-accept-terms')).toHaveAccessibleDescription('You must accept the terms of service');
    for (const field of ['company-name', 'name', 'email', 'accept-terms']) expect(screen.getByTestId(`register-${field}`)).toBeInvalid();
    expect(api.register).not.toHaveBeenCalled();
  });
});
