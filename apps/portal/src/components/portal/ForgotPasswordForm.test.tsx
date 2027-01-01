// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import ForgotPasswordForm from './ForgotPasswordForm';

const originalFetch = globalThis.fetch;
let ok = true;

beforeEach(() => {
  ok = true;
  sessionStorage.clear();
  window.history.replaceState({}, '', '/forgot-password?next=%2Fapprovals#req-1');
  globalThis.fetch = vi.fn(async () => ({
    ok,
    status: ok ? 200 : 500,
    json: async () => (ok ? { success: true } : { error: 'Broken' })
  })) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});

const back = () => screen.getByRole('link', { name: 'Back to login' }).getAttribute('href');
function send() {
  fireEvent.input(screen.getByLabelText('Email address'), { target: { value: 'pat@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
}

describe('ForgotPasswordForm', () => {
  it('"Back to login" keeps the place, before and after sending', async () => {
    render(<ForgotPasswordForm />);
    expect(back()).toMatch(/\/login\?next=%2Fapprovals#req-1$/);
    send();
    await screen.findByText('Check your email');
    expect(back()).toMatch(/\/login\?next=%2Fapprovals#req-1$/);
  });

  it('keeps the place for the reset page only once the link was sent', async () => {
    ok = false;
    render(<ForgotPasswordForm />);
    send();
    await screen.findByRole('alert');
    expect(sessionStorage.getItem('portal-sign-in-place')).toBeNull();
    ok = true;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send reset link' })).toBeTruthy());
    send();
    await screen.findByText('Check your email');
    expect(JSON.parse(sessionStorage.getItem('portal-sign-in-place')!)).toEqual({ place: '/approvals#req-1', at: expect.any(Number) });
  });

  it('does not carry an address of another site', () => {
    window.history.replaceState({}, '', '/forgot-password?next=%2F%2Fevil.example.com');
    render(<ForgotPasswordForm />);
    expect(back()).toMatch(/\/login$/);
  });

  it('announces the error, ties it to the field and focuses it', async () => {
    render(<ForgotPasswordForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    const alert = await screen.findByRole('alert');
    const email = screen.getByLabelText('Email address');
    expect(alert.textContent).toBe('Please enter a valid email address');
    expect(email.getAttribute('aria-invalid')).toBe('true');
    expect(email.getAttribute('aria-describedby')).toBe(alert.id);
    expect(document.activeElement).toBe(email);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
