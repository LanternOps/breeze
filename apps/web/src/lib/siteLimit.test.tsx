import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../stores/auth';
import { runLogoutHooks } from '../stores/logoutHooks';
import { useSiteLimit } from './siteLimit';

const token = (claims: Record<string, unknown>) => `x.${btoa(JSON.stringify(claims))}.x`;
const ORG_TOKEN = token({ scope: 'organization', orgId: 'org-1' });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function signIn(id: string, accessToken: string | null = ORG_TOKEN) {
  act(() => useAuthStore.setState({
    user: { id } as never,
    tokens: (accessToken ? { accessToken } : null) as never,
  }));
}

function Limit({ id = 'limit' }: { id?: string }) {
  return <p data-testid={id}>{useSiteLimit()}</p>;
}
const shown = (id = 'limit') => screen.getByTestId(id).textContent;
const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 10); }));

beforeEach(() => {
  runLogoutHooks();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async () => json({ siteRestricted: true }));
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null, tokens: null });
});

describe('useSiteLimit', () => {
  it.each([[true, 'limited'], [false, 'none']])('siteRestricted %s reads %s, and is unknown until then', async (siteRestricted, want) => {
    fetchWithAuth.mockImplementation(async () => json({ siteRestricted }));
    signIn('u1');
    render(<Limit />);
    expect(shown()).toBe('unknown');
    await waitFor(() => expect(shown()).toBe(want));
    expect(fetchWithAuth).toHaveBeenCalledWith('/users/me');
  });

  it.each(['partner', 'system'])('a %s session has no limit, and nothing is asked', async (scope) => {
    signIn('u1', token({ scope }));
    render(<Limit />);
    await settle();
    expect(shown()).toBe('none');
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('waits for the access token of a page that was just loaded', async () => {
    signIn('u1', null);
    render(<Limit />);
    await settle();
    expect(shown()).toBe('unknown');
    expect(fetchWithAuth).not.toHaveBeenCalled();
    signIn('u1');
    await waitFor(() => expect(shown()).toBe('limited'));
  });

  it('asks again when the same person signs in again in the same tab without a sign-out', async () => {
    signIn('u1');
    render(<Limit />);
    await waitFor(() => expect(shown()).toBe('limited'));
    let answer = (_: Response) => {};
    fetchWithAuth.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    act(() => useAuthStore.setState((state) => ({ sessionGeneration: state.sessionGeneration + 1 })));
    expect(shown()).toBe('unknown');
    await act(async () => answer(json({ siteRestricted: false })));
    expect(shown()).toBe('none');
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it('asks once for all components, and for the next page and a renewed token', async () => {
    signIn('u1');
    const first = render(<><Limit id="a" /><Limit id="b" /></>);
    await waitFor(() => expect([shown('a'), shown('b')]).toEqual(['limited', 'limited']));
    signIn('u1', token({ scope: 'organization', orgId: 'org-1', iat: 2 }));
    first.unmount();
    render(<Limit />);
    expect(shown()).toBe('limited');
    await settle();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an error', async () => json({}, 500)],
    ['no connection', async () => { throw new Error('offline'); }],
    ['an answer without the value', async () => json({ id: 'u1' })],
  ])('after %s it stays unknown, does not ask again on this page, and asks again on the next one', async (_what, answer) => {
    fetchWithAuth.mockImplementation(answer);
    signIn('u1');
    const page = render(<Limit />);
    await settle();
    page.rerender(<><Limit /><Limit id="opened-later" /></>);
    await settle();
    expect([shown(), shown('opened-later')]).toEqual(['unknown', 'unknown']);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);

    page.unmount();
    fetchWithAuth.mockImplementation(async () => json({ siteRestricted: true }));
    render(<Limit />);
    await waitFor(() => expect(shown()).toBe('limited'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it('forgets the answer when another person signs in', async () => {
    signIn('u1');
    render(<Limit />);
    await waitFor(() => expect(shown()).toBe('limited'));
    fetchWithAuth.mockImplementation(async () => json({ siteRestricted: false }));
    signIn('u2');
    expect(shown()).toBe('unknown');
    await waitFor(() => expect(shown()).toBe('none'));
  });

  it('forgets the answer when the person signs out', async () => {
    signIn('u1');
    const page = render(<Limit />);
    await waitFor(() => expect(shown()).toBe('limited'));
    page.unmount();
    act(() => runLogoutHooks());
    fetchWithAuth.mockImplementation(async () => json({ siteRestricted: false }));
    render(<Limit />);
    expect(shown()).toBe('unknown');
    await waitFor(() => expect(shown()).toBe('none'));
  });

  it('a late answer about the person before does not reach the next one', async () => {
    let late!: (r: Response) => void;
    fetchWithAuth.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    signIn('u1');
    render(<Limit />);
    await settle();
    fetchWithAuth.mockImplementation(async () => json({ siteRestricted: false }));
    signIn('u2');
    await waitFor(() => expect(shown()).toBe('none'));
    await act(async () => late(json({ siteRestricted: true })));
    await settle();
    expect(shown()).toBe('none');
  });
});
