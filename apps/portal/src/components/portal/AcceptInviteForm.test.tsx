// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// `astro:transitions/client` is a virtual module Vite cannot resolve under vitest,
// and it is reachable from the api/navigation import chain — mock it out, as
// NewTicketForm.test.tsx does.
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { renderToString } from 'react-dom/server';
import { navigateTo } from '@/lib/navigation';

import AcceptInviteForm from './AcceptInviteForm';

// `buildPortalApiUrl` is deliberately NOT mocked: the whole point of this test is
// to pin the literal path the browser posts to. Issue #2824 — the form posted to
// `/auth/accept-invite`, which resolves to the ADMIN accept-invite route. That
// route reads a different Redis namespace (`invite:*`, not `portal:invite:*`) and
// only ever looks the id up in `users`, so a perfectly valid portal invite came
// back "Invalid or expired invite token" and every portal invite was unusable.
// Every sibling portal auth call (`login`, `logout`, `forgot-password`,
// `reset-password`) already carries the `/portal` prefix.

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ success: true })
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllMocks();
  cleanup();
});

function acceptInviteCall() {
  return (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.find(([url]) =>
    String(url).endsWith('/portal/auth/accept-invite')
  );
}

async function submitValidPassword() {
  render(<AcceptInviteForm token="invite-token-abc" />);
  fireEvent.input(screen.getByLabelText(/new password/i), { target: { value: 'Password123' } });
  fireEvent.input(screen.getByLabelText(/confirm password/i), { target: { value: 'Password123' } });
  fireEvent.submit(screen.getByRole('button'));
  // The form also asks /auth/invite/methods on mount; pick the accept-invite POST.
  await waitFor(() => expect(acceptInviteCall()).toBeDefined());
  return acceptInviteCall()!;
}

describe('AcceptInviteForm — posts to the portal-scoped accept-invite route (#2824)', () => {
  it('posts to /api/v1/portal/auth/accept-invite', async () => {
    const [url] = await submitValidPassword();
    expect(url).toBe('/api/v1/portal/auth/accept-invite');
  });

  it('does NOT post to the admin /api/v1/auth/accept-invite route', async () => {
    const [url] = await submitValidPassword();
    expect(url).not.toBe('/api/v1/auth/accept-invite');
  });

  it('sends the invite token in the body', async () => {
    const [, init] = await submitValidPassword();
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      token: 'invite-token-abc'
    });
  });
});

describe('AcceptInviteForm — pre-hydration fallback must never GET-submit credentials (#2868)', () => {
  // Astro SSRs the island with `client:load`; until React hydrates, the raw
  // HTML is what the browser gets. A bare <form> with no method falls back to
  // a native GET submit that serializes ?password=...&confirmPassword=... into
  // the URL (history, proxies, access logs) and drops the invite token.
  // renderToString reproduces exactly that pre-hydration HTML.

  it('SSR HTML declares method="post" on the form', () => {
    const html = renderToString(<AcceptInviteForm token="invite-token-abc" />);
    expect(html).toMatch(/<form[^>]*method="post"/i);
    // and never an explicit GET or a page action that would carry a query string
    expect(html).not.toMatch(/<form[^>]*method="get"/i);
  });

  it('SSR HTML renders the submit button disabled until hydration', () => {
    // Parse the SSR HTML instead of substring-matching the tag: the button's
    // className contains Tailwind `disabled:` variants, so a naive
    // `toContain('disabled')` passes even when the attribute is missing.
    const container = document.createElement('div');
    container.innerHTML = renderToString(<AcceptInviteForm token="invite-token-abc" />);
    const button = container.querySelector('button[type="submit"]');
    expect(button).not.toBeNull();
    expect(button?.hasAttribute('disabled')).toBe(true);
  });

  it('enables the submit button after hydration and still submits via fetch', async () => {
    render(<AcceptInviteForm token="invite-token-abc" />);
    const button = screen.getByRole('button', {
      name: /set password & activate/i
    }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));

    fireEvent.input(screen.getByLabelText(/new password/i), { target: { value: 'Password123' } });
    fireEvent.input(screen.getByLabelText(/confirm password/i), { target: { value: 'Password123' } });
    fireEvent.click(button);
    await waitFor(() => expect(acceptInviteCall()).toBeDefined());
    expect(acceptInviteCall()![0]).toBe('/api/v1/portal/auth/accept-invite');
  });
});

describe('AcceptInviteForm: an invite that no longer works', () => {
  const INVALID = { ok: false, status: 400, json: async () => ({ error: 'Invalid or expired invite' }) };
  const OFFERS = { ok: true, status: 200, json: async () => ({ password: true, microsoft: false }) };
  let methodsReplies: unknown[];

  beforeEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/accept-invite?token=invite-token-abc');
    methodsReplies = [INVALID];
    globalThis.fetch = vi.fn(async (url: string) =>
      String(url).endsWith('/invite/methods')
        ? (methodsReplies.length > 1 ? methodsReplies.shift() : methodsReplies[0])
        : INVALID
    ) as unknown as typeof fetch;
  });

  async function submitOnceReady() {
    const button = screen.getByRole('button') as HTMLButtonElement;
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    fireEvent.input(screen.getByLabelText(/new password/i), { target: { value: 'Password123' } });
    fireEvent.input(screen.getByLabelText(/confirm password/i), { target: { value: 'Password123' } });
    fireEvent.submit(button);
  }

  it('names both endings and offers the sign-in', async () => {
    render(<AcceptInviteForm token="invite-token-abc" />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('This link has expired or was already used.');
    expect(screen.queryByText(/This invite has expired/)).toBeNull();
    const link = screen.getByRole('link', { name: 'Sign in' });
    expect(link.parentElement!.textContent).toBe('Already set up? Sign in');
    expect(link.getAttribute('href')).toMatch(/\/login$/);
  });

  it('shows the same page without a token', () => {
    render(<AcceptInviteForm token="" />);
    expect(screen.getByText('This link has expired or was already used.', { exact: false })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
  });

  it('the sign-in keeps the place', async () => {
    window.history.replaceState({}, '', '/accept-invite?token=invite-token-abc&next=%2Fapprovals#req-1');
    render(<AcceptInviteForm token="invite-token-abc" />);
    const link = await screen.findByRole('link', { name: 'Sign in' });
    expect(link.getAttribute('href')).toMatch(/\/login\?next=%2Fapprovals#req-1$/);
  });

  it('an invite used up while the form was open ends on the same page', async () => {
    methodsReplies = [OFFERS, INVALID];
    render(<AcceptInviteForm token="invite-token-abc" />);
    await submitOnceReady();
    expect(await screen.findByRole('link', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByLabelText(/new password/i)).toBeNull();
  });

  it('keeps the form and the message when the invite itself still works', async () => {
    methodsReplies = [OFFERS];
    render(<AcceptInviteForm token="invite-token-abc" />);
    await submitOnceReady();
    expect((await screen.findByRole('alert')).textContent).toContain('Invalid or expired invite');
    expect(screen.getByLabelText(/new password/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
  });
});

describe('AcceptInviteForm: back to where the person was going', () => {
  it('uses the place kept from "Request access" in this window, once', async () => {
    sessionStorage.setItem('portal-sign-in-place', JSON.stringify({ place: '/approvals#req-1', at: Date.now() }));
    window.history.replaceState({}, '', '/accept-invite?token=invite-token-abc');
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ user: { id: 'u1' }, tokens: { accessToken: 't', expiresInSeconds: 60 } })
    }) as unknown as typeof fetch;
    await submitValidPassword();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/approvals#req-1', { replace: true }));
    expect(sessionStorage.getItem('portal-sign-in-place')).toBeNull();
  });
});

describe('AcceptInviteForm: errors reach a screen reader', () => {
  it('announces each error, ties it to its field and focuses the first one', async () => {
    render(<AcceptInviteForm token="invite-token-abc" />);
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
