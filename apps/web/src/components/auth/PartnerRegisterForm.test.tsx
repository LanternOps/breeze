import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PartnerRegisterForm from './PartnerRegisterForm';

describe('PartnerRegisterForm test ids', () => {
  it('exposes stable data-testids for every field and the submit button', () => {
    render(<PartnerRegisterForm />);
    for (const id of [
      'register-company-name',
      'register-name',
      'register-email',
      'register-password',
      'register-confirm-password',
      'register-accept-terms',
      'register-submit',
    ]) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
  });
});

describe('PartnerRegisterForm purchase section', () => {
  it('renders no purchase section without an offer or a wisp intent', () => {
    render(<PartnerRegisterForm signupIntent={{ intent: 'cloud' }} offer={null} />);
    expect(screen.queryByTestId('register-purchase-selection')).toBeNull();
  });
  it('keeps the wisp note with a null offer', () => {
    render(<PartnerRegisterForm signupIntent={{ intent: 'wisp' }} offer={null} />);
    expect(screen.getByTestId('register-wisp-note')).toBeInTheDocument();
  });
});

describe('PartnerRegisterForm password', () => {
  const send = (password: string) => {
    const onSubmit = vi.fn();
    render(<PartnerRegisterForm onSubmit={onSubmit} />);
    for (const [id, value] of Object.entries({
      'register-company-name': 'Acme IT',
      'register-name': 'Test User',
      'register-email': 'user@example.com',
      'register-password': password,
      'register-confirm-password': password,
    })) fireEvent.change(screen.getByTestId(id), { target: { value } });
    fireEvent.click(screen.getByTestId('register-accept-terms'));
    fireEvent.click(screen.getByTestId('register-submit'));
    return onSubmit;
  };

  it('names the rule at the field when the capital letter is missing, and sends nothing', async () => {
    const onSubmit = send('password1!');
    await waitFor(() => expect(screen.getByTestId('register-password')).toHaveAccessibleDescription(
      'Use 8 to 128 characters, with a lowercase letter, an uppercase letter and a number.',
    ));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('takes the rule away as soon as it is met, before the field is left', async () => {
    const user = userEvent.setup();
    render(<PartnerRegisterForm />);
    const field = screen.getByTestId('register-password');
    await user.type(field, 'password');
    expect(field).not.toHaveAttribute('aria-invalid');
    await user.tab();
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    await user.type(field, 'A');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await user.type(field, '1');
    await waitFor(() => expect(field).not.toHaveAttribute('aria-invalid'));
    expect(field).toHaveFocus();
  });

  it('sends a password without a symbol, which the server takes', async () => {
    const onSubmit = send('Password1');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ password: 'Password1' })));
  });
});

describe('PartnerRegisterForm, the link to the sign-in page', () => {
  // The message of the field would push the link from under the pointer between press and release.
  it('leaves the focus in a field with a fault while it is pressed', async () => {
    const user = userEvent.setup();
    render(<PartnerRegisterForm />);
    const field = screen.getByTestId('register-email');
    await user.type(field, 'nobody');
    await user.pointer({ keys: '[MouseLeft>]', target: screen.getByRole('link', { name: 'Sign in' }) });
    expect(field).toHaveFocus();
    expect(field).not.toHaveAttribute('aria-invalid');
  });
});

describe('PartnerRegisterForm, the terms', () => {
  // The message of the last field would push them from under the pointer between press and release.
  it.each([
    ['the box', () => screen.getByTestId('register-accept-terms')],
    ['its words', () => screen.getByText('I agree to the', { exact: false, selector: 'label' })],
    ['the terms of service', () => screen.getByRole('link', { name: 'Terms of Service' })],
    ['the privacy policy', () => screen.getByRole('link', { name: 'Privacy Policy' })],
  ])('%s: the focus stays in a field with a fault while it is pressed', async (_what, target) => {
    const user = userEvent.setup();
    render(<PartnerRegisterForm />);
    const field = screen.getByTestId('register-confirm-password');
    await user.type(field, 'nope');
    await user.pointer({ keys: '[MouseLeft>]', target: target() });
    expect(field).toHaveFocus();
    expect(field).not.toHaveAttribute('aria-invalid');
  });

  it('the box is still ticked with the mouse and with the keyboard', async () => {
    const user = userEvent.setup();
    render(<PartnerRegisterForm />);
    const box = screen.getByTestId('register-accept-terms');
    await user.click(box);
    expect(box).toBeChecked();
    box.focus();
    await user.keyboard(' ');
    expect(box).not.toBeChecked();
  });
});
