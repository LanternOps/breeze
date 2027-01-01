// @vitest-environment jsdom
// The three forms that set a password share one rule (lib/passwordRule.ts), with the server's upper limit (#14905).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/replaceLocation', () => ({ replaceLocation: vi.fn() }));

import AcceptInviteForm from './AcceptInviteForm';
import { ProfileSettings } from './ProfileSettings';
import ResetPasswordForm from './ResetPasswordForm';

const originalFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});

const sent = () => vi.mocked(globalThis.fetch).mock.calls.filter(([, init]) => JSON.stringify(init ?? {}).includes('xxxx'));

describe.each([
  ['ResetPasswordForm', () => <ResetPasswordForm token="t" />, /^new password/i, /^confirm new password/i, 'Reset password'],
  ['AcceptInviteForm', () => <AcceptInviteForm token="t" />, /^new password/i, /^confirm password/i, 'Set password & activate'],
  ['ProfileSettings', () => <ProfileSettings />, /^new password/i, /^confirm new password/i, 'Change password'],
])('%s', (_name, form, password, again, submit) => {
  const fill = (value: string) => {
    render(form());
    const current = screen.queryByLabelText(/^current password/i);
    if (current) fireEvent.input(current, { target: { value: 'Old-Password1' } });
    fireEvent.input(screen.getByLabelText(password), { target: { value } });
    fireEvent.input(screen.getByLabelText(again), { target: { value } });
    fireEvent.submit(screen.getByRole('button', { name: submit }));
  };

  it('says that a password of 129 characters is too long, and does not send it', async () => {
    fill(`Aa1${'x'.repeat(126)}`);
    expect(await screen.findByText('Password must be at most 128 characters')).toBeTruthy();
    expect(sent()).toHaveLength(0);
  });

  it('sends one of 128 characters', async () => {
    fill(`Aa1${'x'.repeat(125)}`);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
  });
});
