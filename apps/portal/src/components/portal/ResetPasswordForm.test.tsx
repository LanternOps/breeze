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
