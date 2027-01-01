// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import ResetPasswordForm from './ResetPasswordForm';

const originalFetch = globalThis.fetch;

function respondWith(status: number, body: unknown) {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as typeof fetch;
}

function submit() {
  render(<ResetPasswordForm token="reset-token-abc" />);
  fireEvent.input(screen.getByLabelText(/^new password/i), { target: { value: 'Password123' } });
  fireEvent.input(screen.getByLabelText(/confirm new password/i), { target: { value: 'Password123' } });
  fireEvent.submit(screen.getByRole('button', { name: 'Reset password' }));
}

beforeEach(() => {
  respondWith(200, { success: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllMocks();
  cleanup();
});

describe('ResetPasswordForm', () => {
  it('offers a new link when the server refuses the reset link', async () => {
    respondWith(400, { error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
    submit();

    const link = await screen.findByRole('link', { name: 'Request new link' });
    expect(link.getAttribute('href')).toMatch(/\/forgot-password$/);
    expect(screen.getByText("This link doesn't work")).toBeTruthy();
    // The password form is gone: a new password cannot fix a dead link.
    expect(screen.queryByRole('button', { name: 'Reset password' })).toBeNull();
  });

  it('keeps the form and shows the error for any other refusal', async () => {
    respondWith(400, { error: 'Password is too weak' });
    submit();

    expect(await screen.findByText('Password is too weak')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Request new link' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset password' })).toBeTruthy();
  });

  it('shows the success state when the reset goes through', async () => {
    submit();
    expect(await screen.findByText('Password changed')).toBeTruthy();
  });
});

describe('ResetPasswordForm: back to where the person was going', () => {
  beforeEach(() => {
    sessionStorage.setItem('portal-sign-in-place', JSON.stringify({ place: '/approvals#req-1', at: Date.now() }));
    window.history.replaceState({}, '', '/reset-password?token=reset-token-abc');
  });
  afterEach(() => sessionStorage.clear());

  it('"Sign in" keeps the place of this browser window and uses it up', async () => {
    submit();
    const link = await screen.findByRole('link', { name: 'Sign in' });
    expect(link.getAttribute('href')).toMatch(/\/login\?next=%2Fapprovals#req-1$/);
    expect(sessionStorage.getItem('portal-sign-in-place')).toBeNull();
  });

  it('"Request new link" keeps the place', async () => {
    respondWith(400, { error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
    submit();
    const link = await screen.findByRole('link', { name: 'Request new link' });
    expect(link.getAttribute('href')).toMatch(/\/forgot-password\?next=%2Fapprovals#req-1$/);
  });
});

describe('ResetPasswordForm: errors reach a screen reader', () => {
  it('announces each error, ties it to its field and focuses the first one', async () => {
    render(<ResetPasswordForm token="reset-token-abc" />);
    const password = screen.getByLabelText(/^new password/i);
    const confirm = screen.getByLabelText(/^confirm/i);
    // The rules stay connected whether or not there is an error.
    expect(password.getAttribute('aria-describedby')).toBe('password-rules');
    fireEvent.submit(password.closest('form')!);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Password must be at least 8 characters');
    expect(password.getAttribute('aria-invalid')).toBe('true');
    expect(password.getAttribute('aria-describedby')).toBe(`password-rules ${alert.id}`);
    expect(document.activeElement).toBe(password);

    fireEvent.input(password, { target: { value: 'Password123' } });
    fireEvent.input(confirm, { target: { value: 'Password124' } });
    fireEvent.submit(password.closest('form')!);
    const mismatch = await screen.findByText("Passwords don't match");
    expect(mismatch.getAttribute('role')).toBe('alert');
    expect(confirm.getAttribute('aria-invalid')).toBe('true');
    expect(confirm.getAttribute('aria-describedby')).toBe(mismatch.id);
    expect(password.getAttribute('aria-invalid')).toBe('false');
    expect(document.activeElement).toBe(confirm);
  });
});
