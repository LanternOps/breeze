import { useState } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/featuresStore', () => ({ useRegistrationGate: () => ({ enabled: false, loaded: true }) }));

import LoginForm from './LoginForm';

describe('LoginForm by keyboard', () => {
  it('Tab goes from the address to the password, and only then to the forgotten password', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<LoginForm onSubmit={onSubmit} />);
    await user.click(screen.getByLabelText('Email'));
    await user.keyboard('tech@example.com{Tab}');
    expect(screen.getByLabelText('Password')).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveFocus();
    await user.tab();
    expect(screen.getByTestId('login-submit')).toHaveFocus();
  });

  it('address, Tab, password, Enter signs in', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<LoginForm onSubmit={onSubmit} />);
    await user.click(screen.getByLabelText('Email'));
    await user.keyboard('tech@example.com{Tab}not-the-one{Enter}');
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ email: 'tech@example.com', password: 'not-the-one' }));
  });

  it('ties the reason to a wrong field, says it, and puts the person into the field', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<LoginForm onSubmit={onSubmit} />);
    await user.click(screen.getByLabelText('Email'));
    // The browser itself stops what has no "@"; this is what it lets through.
    await user.keyboard('nobody@example{Tab}{Enter}');
    const email = screen.getByLabelText('Email');
    await vi.waitFor(() => expect(email).toHaveFocus());
    expect(email).toBeInvalid();
    expect(email).toHaveAccessibleDescription('Enter a valid email address');
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription('Password must be at least 8 characters');
    expect(screen.getAllByRole('alert').map((el) => el.textContent)).toContain('Enter a valid email address');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('says a refusal and leaves the focus where it was; a second Enter sends nothing more', async () => {
    const user = userEvent.setup();
    let answer: () => void = () => {};
    const send = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    function Page() {
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState<string>();
      return (
        <LoginForm loading={loading} errorMessage={error} onSubmit={async () => {
          setLoading(true);
          setError(undefined);
          await send();
          setError('Invalid email or password');
          setLoading(false);
        }} />
      );
    }
    render(<Page />);
    const regions = screen.getAllByRole('alert');
    await user.type(screen.getByLabelText('Email'), 'tech@example.com');
    await user.type(screen.getByLabelText('Password'), 'not-the-one');
    const button = screen.getByTestId('login-submit');
    button.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(send).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
    await act(async () => answer());
    expect(button).toHaveFocus();
    expect(regions.find((el) => el.textContent === 'Invalid email or password')).toBeTruthy();
  });
});

describe('LoginForm when the address turns out to sign in elsewhere', () => {
  function Page({ onSubmit, onSelect }: { onSubmit: (v: unknown) => void; onSelect: () => void }) {
    const [prompt, setPrompt] = useState(false);
    return (
      <>
        <LoginForm
          onSubmit={onSubmit}
          ssoPrompt={prompt ? { email: 'tech@example.com', providerName: 'Example ID', onSelect, onUsePassword: () => setPrompt(false) } : null}
        />
        <button type="button" data-testid="answer" tabIndex={-1} onClick={() => setPrompt(true)}>answer</button>
      </>
    );
  }
  const setup = () => {
    const onSubmit = vi.fn();
    const onSelect = vi.fn();
    render(<Page onSubmit={onSubmit} onSelect={onSelect} />);
    // Not by a press: that would take the focus along.
    return { user: userEvent.setup(), onSubmit, onSelect, arrive: () => act(async () => screen.getByTestId('answer').click()) };
  };

  it('keeps the field that the person types in, says where the address signs in, and Enter still sends the password', async () => {
    const { user, onSubmit, onSelect, arrive } = setup();
    const line = screen.getByRole('status');
    expect(line).toBeEmptyDOMElement();
    await user.type(screen.getByLabelText('Email'), 'tech@example.com');
    await user.tab();
    await user.keyboard('half');
    await arrive();
    expect(screen.getByLabelText('Password')).toHaveFocus();
    expect(line).toHaveTextContent('This address signs in with Example ID.');
    await user.keyboard('-typed{Enter}');
    expect(onSubmit).toHaveBeenCalledWith({ email: 'tech@example.com', password: 'half-typed' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('takes nothing away under the next Tab, and the other way comes after Sign in', async () => {
    const { user, onSelect, arrive } = setup();
    await user.click(screen.getByLabelText('Password'));
    await arrive();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveFocus();
    await user.tab();
    expect(screen.getByTestId('login-submit')).toHaveFocus();
    await user.tab();
    expect(screen.getByTestId('org-sso-button')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps Sign in when the focus is already on it', async () => {
    const { arrive } = setup();
    screen.getByTestId('login-submit').focus();
    await arrive();
    expect(screen.getByTestId('login-submit')).toHaveFocus();
  });

  it('changes the form at once while the person is elsewhere, and goes back into the password on request', async () => {
    const { user, arrive } = setup();
    await user.type(screen.getByLabelText('Email'), 'Tech@Example.com');
    await arrive();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.getByLabelText('Email')).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('This address signs in with Example ID.');
    screen.getByTestId('org-sso-use-password').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByLabelText('Password')).toHaveFocus();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('goes one way at a time while both buttons are there', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const onSelect = vi.fn();
    const form = (loading: boolean, sso: 'none' | 'known' | 'leaving') => (
      <LoginForm
        loading={loading}
        onSubmit={onSubmit}
        ssoPrompt={sso === 'none' ? null : { email: 'tech@example.com', providerName: 'Example ID', onSelect, onUsePassword: () => {}, busy: sso === 'leaving' }}
      />
    );
    const { rerender } = render(form(false, 'none'));
    await user.type(screen.getByLabelText('Email'), 'tech@example.com');
    await user.type(screen.getByLabelText('Password'), 'long-enough');
    rerender(form(false, 'leaving'));
    await user.keyboard('{Enter}');
    await act(async () => {});
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(form(true, 'known'));
    screen.getByTestId('org-sso-button').focus();
    await user.keyboard('{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
  });
});
