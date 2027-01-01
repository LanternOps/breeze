/** Sign-in and blocked screens, the sign-in screen OVER the pane, and the account row at its foot. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { App, type AppProps } from './App';
import { __resetSessionForTests, reExchange, signIn, type TechPersonaSession } from '../auth/session';
import type { HostAdapter } from '../host/types';

const KEY = 'breeze-office-addin-session-v2';
const ANNA = { id: 'u-1', email: 'anna@example.com', name: 'Anna' };
const BEN = { id: 'u-2', email: 'ben@example.com', name: 'Ben' };
const TECH = { id: 't-1', email: 'tech@example.com', name: 'Tech' };

const msal = vi.hoisted(() => ({ popup: vi.fn() }));
vi.mock('@azure/msal-browser', () => ({
  PublicClientApplication: class {
    initialize = async () => {};
    getAllAccounts = () => [];
    getActiveAccount = () => null;
    setActiveAccount = () => {};
    acquireTokenSilent = async () => Promise.reject(new Error('no account'));
    acquireTokenPopup = msal.popup;
    clearCache = async () => {};
  },
  CacheLookupPolicy: { AccessTokenAndRefreshToken: 2 },
}));

const host: HostAdapter = {
  captureContext: async () => undefined,
  captureName: async () => undefined,
  captureSelectionAddress: async () => undefined,
  subscribeSelectionChanged: () => () => {},
  toolExecutors: {},
  mutatingTools: new Set<string>(),
  buildPreview: async (toolName: string) => ({ kind: 'summary' as const, toolName, target: 'x', description: 'x' }),
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function seed(user = ANNA, extra: Record<string, unknown> = {}): void {
  sessionStorage.setItem(
    KEY,
    JSON.stringify({
      v: 2,
      persona: 'client',
      sessionToken: 'tok',
      expiresAt: Date.now() + 60_000,
      user,
      org: { id: 'o-1' },
      branding: null,
      ...extra,
    }),
  );
}
const seedTech = () => seed(TECH, { persona: 'tech', partner: { id: 'p-1' } });

const clientExchange = (user = ANNA) => ({ accessToken: 'tok-2', expiresInSeconds: 3600, user, org: { id: 'o-1' } });
const techExchange = { persona: 'tech', accessToken: 'tok-t', expiresInSeconds: 3600, user: TECH, partner: { id: 'p-1' } };

/** Templates and everything else answer empty; the exchange answers what the test says. */
function stubExchange(respond: () => Response | Promise<Response>) {
  const exchange = vi.fn(respond);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => (String(url).includes('/auth/exchange') ? exchange() : json(200, []))),
  );
  return exchange;
}
function sso(ok: boolean) {
  const getAccessToken = vi.fn(async () => (ok ? 'entra' : Promise.reject(new Error('13001'))));
  vi.stubGlobal('OfficeRuntime', { auth: { getAccessToken } });
  return getAccessToken;
}

function TechPane({ session }: { session: TechPersonaSession }) {
  const [text, setText] = useState('');
  return (
    <input data-testid="tech-field" aria-label={session.user.email} value={text} onChange={(e) => setText(e.target.value)} />
  );
}
const Extra = <button data-testid="tech-extra">Technician sign-in</button>;
const show = (props: Partial<AppProps> = {}) => render(<App host={host} clientHost="word" {...props} />);
const draft = () => screen.getByTestId('composer-input') as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(draft(), { target: { value: text } });

/** The session runs out and nobody can sign in silently. */
async function runOut(): Promise<void> {
  sso(false);
  await act(async () => {
    await reExchange().catch(() => {});
  });
}

beforeEach(() => {
  __resetSessionForTests();
  sessionStorage.clear();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true); // jsdom: false until something has the focus
  msal.popup.mockReset();
  msal.popup.mockRejectedValue(Object.assign(new Error('x'), { errorCode: 'user_cancelled' }));
});
afterEach(() => {
  cleanup();
  __resetSessionForTests(); // no tries of one test in the next
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the session runs out in an open pane', () => {
  it('without a click: the time comes, one silent try, then the sign-in screen over the pane with the typed text below', async () => {
    vi.useFakeTimers();
    seed();
    stubExchange(() => json(200, clientExchange()));
    const getAccessToken = sso(false);
    show();
    type('What changed since last month?');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    // Twice: the second time it is certain that the connection was there.
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('signin-button')).toBeTruthy();
    expect(draft().value).toBe('What changed since last month?');
    // Nothing below can be reached by keyboard or screen reader.
    expect(draft().closest('[inert]')).not.toBeNull();
    expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe('true');
  });

  it('with Office sign-in working nobody notices', async () => {
    vi.useFakeTimers();
    seed();
    const exchange = stubExchange(() => json(200, clientExchange()));
    sso(true);
    show();
    type('abc');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('signin-button')).toBeNull();
    expect(draft().value).toBe('abc');
  });

  /** The session runs out while the exchange cannot be reached. */
  async function noConnection(): Promise<void> {
    sso(true);
    stubExchange(() => Promise.reject(new TypeError('Failed to fetch')));
    await act(async () => void (await reExchange().catch(() => {})));
  }

  it('without a connection: one quiet line, no screen, and the text can still be typed', async () => {
    seed();
    stubExchange(() => json(200, clientExchange()));
    show();
    const field = await screen.findByTestId('composer-input');
    type('half a');
    field.focus();
    expect(screen.getByTestId('reconnecting').textContent).toBe('');
    await noConnection();
    const line = screen.getByTestId('reconnecting');
    expect(line.textContent).toMatch(/connection to Breeze/i);
    expect(line.getAttribute('role')).toBe('status');
    expect(screen.queryByTestId('signin-button')).toBeNull();
    expect(field.closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(field);
    type('half a question');
    expect(draft().value).toBe('half a question');
  });

  it.each(['online', 'focus'])('at `%s` it tries again, and the line goes', async (signal) => {
    seed();
    stubExchange(() => json(200, clientExchange()));
    show();
    await screen.findByTestId('composer-input');
    type('keep me');
    await noConnection();
    const exchange = stubExchange(() => json(200, clientExchange()));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 1_500);
    act(() => void window.dispatchEvent(new Event(signal)));
    await waitFor(() => expect(screen.getByTestId('reconnecting').textContent).toBe(''));
    clock.mockRestore();
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(draft().value).toBe('keep me');
  });

  it('a refusal after that puts the screen there and takes the line away', async () => {
    seed();
    stubExchange(() => json(200, clientExchange()));
    show();
    await screen.findByTestId('composer-input');
    await noConnection();
    stubExchange(() => json(403, { error: 'disabled' }));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 1_500);
    act(() => void window.dispatchEvent(new Event('online')));
    await screen.findByTestId('blocked-disabled');
    clock.mockRestore();
    expect(screen.getByTestId('reconnecting').textContent).toBe('');
  });

  it('while the person works in the document the screen does not take the focus; it gets it with the pane', async () => {
    seed();
    stubExchange(() => json(200, clientExchange()));
    show();
    await screen.findByTestId('composer-input');
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await runOut();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(false);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    // Only once: later the person moves the focus.
    screen.getByTestId('signin-button').focus();
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(document.activeElement).toBe(screen.getByTestId('signin-button'));
  });

  it('a computer that slept: looks when the pane gets the focus back', async () => {
    seed(ANNA, { expiresAt: Date.now() + 200 });
    stubExchange(() => json(200, clientExchange()));
    const getAccessToken = sso(false);
    show();
    await screen.findByTestId('composer-input');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 3_600_000);
    act(() => void window.dispatchEvent(new Event('focus')));
    await screen.findByTestId('signin-button');
    clock.mockRestore();
    expect(getAccessToken).toHaveBeenCalledTimes(2);
  });

  it('the same person signs in: text, field and focus are where they were, and nothing is sent', async () => {
    seed();
    stubExchange(() => json(200, clientExchange()));
    show();
    const field = await screen.findByTestId('composer-input');
    type('not sent yet');
    field.focus();
    await runOut();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    sso(true);
    fireEvent.click(screen.getByTestId('signin-button'));
    await waitFor(() => expect(screen.queryByTestId('signin-button')).toBeNull());
    expect(screen.getByTestId('composer-input')).toBe(field);
    expect(draft().value).toBe('not sent yet');
    expect(field.closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(field);
    const urls = vi.mocked(fetch).mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('/messages') || u.endsWith('/client-ai/sessions'))).toBe(false);
  });

  it('another person signs in: the pane starts empty', async () => {
    seed();
    stubExchange(() => json(200, clientExchange(BEN)));
    show();
    await screen.findByTestId('composer-input');
    type('private to Anna');
    await runOut();
    sso(true);
    fireEvent.click(screen.getByTestId('signin-button'));
    await waitFor(() => expect(screen.queryByTestId('signin-button')).toBeNull());
    expect(draft().value).toBe('');
    expect(document.body.textContent).toContain('ben@example.com');
    expect(document.body.textContent).not.toContain('anna@example.com');
  });

  it('another person by the silent try: also empty', async () => {
    seed();
    stubExchange(() => json(200, clientExchange(BEN)));
    show();
    await screen.findByTestId('composer-input');
    type('private to Anna');
    sso(true);
    await act(async () => void (await reExchange()));
    expect(draft().value).toBe('');
  });

  it("the technician's pane stays too", async () => {
    seedTech();
    stubExchange(() => json(200, techExchange));
    show({ clientHost: 'outlook', exchangePath: '/office-addin/auth/exchange', techPane: TechPane, signInExtra: Extra });
    fireEvent.change(await screen.findByTestId('tech-field'), { target: { value: 'half a ticket' } });
    await runOut();
    expect(screen.getByTestId('tech-extra')).toBeTruthy();
    sso(true);
    fireEvent.click(screen.getByTestId('signin-button'));
    await waitFor(() => expect(screen.queryByTestId('signin-button')).toBeNull());
    expect((screen.getByTestId('tech-field') as HTMLInputElement).value).toBe('half a ticket');
  });

  it('access that was switched off shows the blocked screen over the pane, and "Check again" brings it back', async () => {
    seed();
    let allowed = false;
    stubExchange(() => (allowed ? json(200, clientExchange()) : json(403, { error: 'disabled' })));
    sso(true);
    show();
    await screen.findByTestId('composer-input');
    type('keep me');
    await act(async () => void (await reExchange().catch(() => {})));
    expect(screen.getByTestId('blocked-disabled')).toBeTruthy();
    allowed = true;
    fireEvent.click(screen.getByTestId('blocked-retry'));
    await waitFor(() => expect(screen.queryByTestId('blocked-disabled')).toBeNull());
    expect(draft().value).toBe('keep me');
  });
});

describe('no dead ends on the blocked screens', () => {
  it.each([
    [404, { error: 'tenant_not_provisioned' }, 'not_provisioned'],
    [403, { error: 'disabled' }, 'disabled'],
    [403, { error: 'user_not_permitted' }, 'user_not_permitted'],
    [403, { error: 'account_inactive' }, 'account_inactive'],
    [503, { error: 'service_unavailable' }, 'retryable'],
    [403, { error: 'binding_denied', reason: 'revoked_relink' }, 'relink_required'],
    [403, { error: 'binding_denied', reason: 'user_inactive' }, 'access_revoked'],
  ])('%s %o: check again, another account and the technician link', async (status, body, kind) => {
    sso(true);
    const exchange = stubExchange(() => json(status, body));
    show({ signInExtra: Extra });
    await screen.findByTestId(`blocked-${kind}`);
    expect(screen.getByTestId('blocked-retry').textContent).toBe('Check again');
    expect(screen.getByTestId('use-another-account')).toBeTruthy();
    expect(screen.getByTestId('tech-extra')).toBeTruthy();
    const before = exchange.mock.calls.length;
    fireEvent.click(screen.getByTestId('blocked-retry'));
    await waitFor(() => expect(screen.getByTestId('blocked-still').textContent).toMatch(/still/i));
    expect(exchange.mock.calls.length).toBe(before + 1);
  });

  it('a technician where there is no technician pane gets both ways out as well', async () => {
    seedTech();
    show();
    await screen.findByTestId('blocked-unsupported_persona');
    expect(screen.getByTestId('blocked-retry')).toBeTruthy();
    expect(screen.getByTestId('use-another-account')).toBeTruthy();
  });

  it('"Use another account" opens the choice, and the chosen person gets in', async () => {
    sso(true);
    let n = 0;
    stubExchange(() => (n++ === 0 ? json(403, { error: 'user_not_permitted' }) : json(200, clientExchange(BEN))));
    show();
    await screen.findByTestId('blocked-user_not_permitted');
    msal.popup.mockResolvedValue({ accessToken: 'ben', account: {} });
    fireEvent.click(screen.getByTestId('use-another-account'));
    await screen.findByTestId('composer-input');
    expect(msal.popup.mock.calls[0]![0]).toMatchObject({ prompt: 'select_account' });
  });

  it('a cancelled choice stays on the blocked screen and says so', async () => {
    sso(true);
    stubExchange(() => json(403, { error: 'disabled' }));
    show();
    await screen.findByTestId('blocked-disabled');
    fireEvent.click(screen.getByTestId('use-another-account'));
    expect((await screen.findByTestId('signin-error')).textContent).toMatch(/cancelled/i);
    expect(screen.getByTestId('blocked-disabled')).toBeTruthy();
  });

  it('a second click while one try is under way does nothing', async () => {
    sso(true);
    let n = 0;
    const exchange = stubExchange(() =>
      n++ === 0 ? json(403, { error: 'disabled' }) : new Promise<Response>(() => {}),
    );
    show();
    const again = await screen.findByTestId('blocked-retry');
    fireEvent.click(again);
    fireEvent.click(again);
    fireEvent.click(screen.getByTestId('use-another-account'));
    await waitFor(() => expect(exchange).toHaveBeenCalledTimes(2));
    expect(msal.popup).not.toHaveBeenCalled();
    expect(again.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('the sign-in screen', () => {
  it('a late failure does not cover a pane that somebody opened another way', async () => {
    seed();
    stubExchange(() => json(200, clientExchange()));
    show();
    await screen.findByTestId('composer-input');
    await runOut();
    let fail!: (e: unknown) => void;
    msal.popup.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    fireEvent.click(screen.getByTestId('use-another-account'));
    await waitFor(() => expect(msal.popup).toHaveBeenCalled());
    sso(true);
    await act(async () => void (await signIn({ interactive: true })));
    expect(screen.queryByTestId('signin-button')).toBeNull();
    await act(async () => fail({ errorCode: 'user_cancelled' }));
    expect(screen.queryByTestId('signin-button')).toBeNull();
  });

  it('a screen that replaces another one takes the focus', async () => {
    sso(false);
    stubExchange(() => json(403, { error: 'disabled' }));
    show();
    const button = await screen.findByTestId('signin-button');
    expect(document.activeElement).toBe(document.body);
    button.focus();
    sso(true);
    fireEvent.click(button);
    const blocked = await screen.findByTestId('blocked-disabled');
    expect(document.activeElement?.contains(blocked)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('says what to do about a blocked popup', async () => {
    sso(false);
    stubExchange(() => json(200, {}));
    show();
    msal.popup.mockRejectedValue(Object.assign(new Error('x'), { errorCode: 'popup_window_error' }));
    fireEvent.click(await screen.findByTestId('signin-button'));
    const error = await screen.findByTestId('signin-error');
    expect(error.textContent).toMatch(/blocked the Microsoft sign-in popup.*allow popups/i);
    expect(error.getAttribute('role')).toBe('alert');
  });
});

describe('the foot of the pane', () => {
  it('says who is signed in, without the technician link, and signs out to a screen that does not sign in by itself', async () => {
    seed();
    const getAccessToken = sso(true);
    stubExchange(() => json(200, clientExchange()));
    const { unmount } = show({ signInExtra: Extra });
    expect((await screen.findByTestId('signed-in-as')).textContent).toBe('Signed in as anna@example.com');
    expect(screen.queryByTestId('tech-extra')).toBeNull();
    fireEvent.click(screen.getByTestId('sign-out'));
    await screen.findByTestId('signin-button');
    expect(screen.queryByTestId('composer-input')).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    unmount();
    show();
    await screen.findByTestId('signin-button');
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('is there for a technician, without the technician link', async () => {
    seedTech();
    show({ techPane: TechPane, signInExtra: Extra });
    await screen.findByTestId('tech-field');
    expect(screen.getByTestId('signed-in-as').textContent).toBe('Signed in as tech@example.com');
    expect(screen.queryByTestId('tech-extra')).toBeNull();
    fireEvent.click(screen.getByTestId('sign-out'));
    await screen.findByTestId('signin-button');
  });
});
