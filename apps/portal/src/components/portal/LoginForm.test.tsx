// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/replaceLocation', () => ({ replaceLocation: vi.fn() }));

import { navigateTo } from '@/lib/navigation';
import { LoginForm } from './LoginForm';

const originalFetch = globalThis.fetch;
const USER = { id: 'u1', email: 'pat@example.com', name: 'Pat', organizationId: 'o1' };

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState({}, '', '/login');
  globalThis.fetch = vi.fn(async (url: string) => {
    if (String(url).endsWith('/portal/auth/methods')) {
      return { ok: true, status: 200, json: async () => ({ password: true, microsoft: true, requestAccess: true }) };
    }
    if (String(url).endsWith('/portal/auth/login')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ user: USER, accessToken: 't', tokens: { accessToken: 't', expiresInSeconds: 60 } })
      };
    }
    if (String(url).endsWith('/portal/auth/oidc/entra/start')) {
      return { ok: true, status: 200, json: async () => ({ redirectUrl: 'https://idp.example.com/a' }) };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
  vi.clearAllMocks();
});

function signIn() {
  fireEvent.input(screen.getByTestId('portal-login-email'), { target: { value: 'pat@example.com' } });
  fireEvent.input(screen.getByTestId('portal-login-password'), { target: { value: 'Password123' } });
  fireEvent.click(screen.getByTestId('portal-login-submit'));
}

describe('LoginForm: back to where the person was going', () => {
  it.each([
    ['/login?next=%2Fagreements', '/agreements'],
    ['/login?next=%2Fpayment-methods', '/payment-methods'],
    ['/login?next=%2Fapprovals#req-1', '/approvals#req-1'],
    ['/login?next=%2F%2Fevil.example.com#req-1', '/'],
    ['/login', '/']
  ])('%s leads to %s', async (url, target) => {
    window.history.replaceState({}, '', url);
    render(<LoginForm />);
    signIn();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(target, { replace: true }));
  });

  it('keeps the part after # through Microsoft sign-in', async () => {
    window.history.replaceState({}, '', '/login?next=%2Fapprovals#req-1');
    render(<LoginForm />);
    fireEvent.click(await screen.findByTestId('portal-login-microsoft'));
    await waitFor(() => expect(sessionStorage.getItem('portal-oidc-next')).toBe('/approvals#req-1'));
  });

  it.each([
    ['%2Fapprovals#a%2526b', '/approvals#a%2526b'],
    ['%2Fapprovals#100%25', '/approvals#100%25'],
    ['%2Ftickets%3Fq%3D100%2525', '/tickets?q=100%'],
    ['%2Fapprovals%23req-1', '/approvals#req-1']
  ])('next=%s ends on the same page with Microsoft as with a password', async (next, target) => {
    window.history.replaceState({}, '', `/login?next=${next}`);
    const start = render(<LoginForm />);
    fireEvent.click(await screen.findByTestId('portal-login-microsoft'));
    await waitFor(() => expect(sessionStorage.getItem('portal-oidc-next')).not.toBeNull());
    start.unmount();
    window.history.replaceState({}, '', '/login?sso=signed_in');
    const back = render(<LoginForm />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(target, { replace: true }));
    back.unmount();

    vi.mocked(navigateTo).mockClear();
    window.history.replaceState({}, '', `/login?next=${next}`);
    render(<LoginForm />);
    signIn();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(target, { replace: true }));
  });

  it('a refused Microsoft sign-in keeps the place for the password and the other links', async () => {
    sessionStorage.setItem('portal-oidc-next', '/approvals#req-1');
    window.history.replaceState({}, '', '/login?sso=account_exists&p=google');
    render(<LoginForm />);
    expect((await screen.findByTestId('portal-login-sso-banner')).textContent).toContain('connect Google');
    expect(screen.getByRole('link', { name: 'Forgot your password?' }).getAttribute('href')).toMatch(
      /\/forgot-password\?next=%2Fapprovals#req-1$/
    );
    signIn();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/approvals#req-1', { replace: true }));
  });

  it('a refused sign-in never brings back an address of another site', async () => {
    sessionStorage.setItem('portal-oidc-next', '//evil.example.com/invoices');
    window.history.replaceState({}, '', '/login?sso=unavailable');
    render(<LoginForm />);
    await screen.findByTestId('portal-login-sso-banner');
    expect(window.location.search).toBe('?sso=unavailable');
    signIn();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/', { replace: true }));
  });

  it('takes the place along to "Forgot your password?" and "Request access"', async () => {
    window.history.replaceState({}, '', '/login?next=%2Fapprovals#req-1');
    render(<LoginForm />);
    const request = await screen.findByTestId('login-request-access');
    expect(request.getAttribute('href')).toMatch(/\/request-access\?next=%2Fapprovals#req-1$/);
    expect(screen.getByRole('link', { name: 'Forgot your password?' }).getAttribute('href')).toMatch(
      /\/forgot-password\?next=%2Fapprovals#req-1$/
    );
  });

  it('the first render leaves the place out so it matches the server HTML', () => {
    window.history.replaceState({}, '', '/login?next=%2Fapprovals#req-1');
    expect(renderToString(<LoginForm />)).not.toContain('next=');
  });

  it('forgets a place kept for a reset once the person is signed in', async () => {
    sessionStorage.setItem('portal-sign-in-place', JSON.stringify({ place: '/invoices', at: Date.now() }));
    render(<LoginForm />);
    signIn();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/', { replace: true }));
    expect(sessionStorage.getItem('portal-sign-in-place')).toBeNull();
  });
});

describe('LoginForm: errors reach a screen reader', () => {
  it('announces each error, ties it to its field and focuses the first one', async () => {
    render(<LoginForm />);
    const email = screen.getByTestId('portal-login-email');
    const password = screen.getByTestId('portal-login-password');
    expect(email.getAttribute('aria-invalid')).toBe('false');
    expect(email.hasAttribute('aria-describedby')).toBe(false);
    fireEvent.click(screen.getByTestId('portal-login-submit'));

    expect(await screen.findAllByRole('alert')).toHaveLength(2);
    expect(email.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(email.getAttribute('aria-describedby')!)!.textContent).toBe(
      'Please enter a valid email address'
    );
    expect(password.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(password.getAttribute('aria-describedby')!)!.textContent).toBe('Password is required');
    expect(document.activeElement).toBe(email);
  });

  it('focuses the password when only the password is missing', async () => {
    render(<LoginForm />);
    fireEvent.input(screen.getByTestId('portal-login-email'), { target: { value: 'pat@example.com' } });
    fireEvent.click(screen.getByTestId('portal-login-submit'));
    await screen.findByRole('alert');
    expect(document.activeElement).toBe(screen.getByTestId('portal-login-password'));
  });
});
