/**
 * Signed out in the middle of work, through the real request layer: the api
 * functions are not replaced here, only `fetch` is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { __resetSessionForTests, ApiError, clearSession } from '@breeze/office-addin-core';
import { getOfficeMock } from '../__tests__/officeMock';
import { createTicketFromEmail, type FromEmailRequest } from './api';
import { describeError, isOutcomeUnknown } from './messages';
import { TechPane } from './TechPane';

const SIGNED_OUT = 'You were signed out, so nothing was sent. Sign in again, then repeat.';
const NO_CONNECTION = 'There was no connection to Breeze, so nothing was sent. Try again.';
const session = {
  v: 2 as const, persona: 'tech' as const, sessionToken: 'tech-tok', expiresAt: Date.now() + 3_600_000,
  user: { id: 'u-2', email: 'tech@example.com', name: 'Tech User' }, partner: { id: 'p-1' },
};
const KEY = 'breeze-office-addin-session-v2';
const signIn = () => sessionStorage.setItem(KEY, JSON.stringify(session));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Path fragment -> answer; everything else gets an empty success. */
let answers: Record<string, () => Response | Promise<Response>>;
let sent: string[];
beforeEach(() => {
  __resetSessionForTests();
  clearSession();
  signIn();
  sent = [];
  answers = {
    'email-context': () => json({
      itemGeneration: 0, org: { id: 'org-1', name: 'Example Org' }, contacts: [], threadMatchedTicket: null,
      openTickets: [], recentTickets: [], orgSummary: null, inboundPathConfigured: true,
    }),
    'time/running': () => json({ running: null }),
    'work-types': () => json({ workTypes: [] }),
    'tickets/draft': () => json({ error: 'ai_unavailable' }, 503),
    // The silent sign-in is refused, so a screen comes and only the person can sign in again.
    'auth/exchange': () => json({ error: 'invalid_token' }, 401),
  };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (url: string) => {
    sent.push(url);
    const key = Object.keys(answers).find((k) => String(url).includes(k));
    return key ? answers[key]!() : json({});
  });
  getOfficeMock().setItem(
    {
      subject: 'Printer down', body: 'Jammed.', internetMessageId: '<a@example.com>',
      from: { displayName: 'Sender', emailAddress: 'a@example.com' },
    },
    'read',
  );
});
afterEach(() => {
  cleanup();
  clearSession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('signed out', () => {
  it('says that nothing was sent, keeps the text, and the sentence goes when the next request works', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<TechPane session={session} />);
    fireEvent.click(await screen.findByTestId('create-ticket-button'));
    fireEvent.change(screen.getByTestId('create-ticket-subject'), { target: { value: 'Mine' } });
    await waitFor(() => expect(screen.getByTestId('time-idle')).toBeTruthy());

    clearSession();
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(screen.getByTestId('tech-banner').textContent).toContain(SIGNED_OUT));
    expect(sent.some((url) => url.includes('from-email'))).toBe(false);

    // The timer is read every 30 seconds. It fails while signed out…
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByTestId('tech-banner')).toBeTruthy();
    expect(screen.getByTestId('time-read-error').textContent).toContain(SIGNED_OUT);

    // …and works once the technician is signed in again.
    signIn();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.queryByTestId('tech-banner')).toBeNull();
    expect(screen.queryByTestId('time-read-error')).toBeNull();
    expect((screen.getByTestId('create-ticket-subject') as HTMLInputElement).value).toBe('Mine');
  });

  it('any request that works takes the sentence away, also in the search and the timer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers['orgs/search'] = () => json({ orgs: [] });
    render(<TechPane session={session} />);
    fireEvent.click(await screen.findByTestId('org-change'));
    await waitFor(() => expect(screen.getByTestId('time-idle')).toBeTruthy());
    clearSession();
    fireEvent.change(screen.getByTestId('org-search-input'), { target: { value: 'Ex' } });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByTestId('org-search-error').textContent).toBe(SIGNED_OUT);
    expect(screen.getByTestId('time-read-error').textContent).toContain(SIGNED_OUT);

    signIn();
    answers['tickets/draft'] = () => json({ draft: { subject: 's', summary: 's', suggestedTimeMinutes: 5, inputTokens: 1, outputTokens: 1 } });
    fireEvent.click(screen.getByTestId('create-ticket-button')); // asks for the AI draft
    await waitFor(() => expect(screen.queryByTestId('org-search-error')).toBeNull());
    expect(screen.queryByTestId('time-read-error')).toBeNull();
  });

  it('no connection to renew the sign-in: no screen comes, so it does not speak of signing in', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let renewed: unknown = null;
    answers['auth/exchange'] = () => {
      if (!renewed) throw new TypeError('Failed to fetch');
      return json(renewed);
    };
    render(<TechPane session={session} />);
    fireEvent.click(await screen.findByTestId('create-ticket-button'));
    fireEvent.click(screen.getByTestId('org-change'));
    await waitFor(() => expect(screen.getByTestId('time-idle')).toBeTruthy());

    clearSession();
    sessionStorage.setItem(KEY, JSON.stringify({ ...session, expiresAt: 0 }));
    fireEvent.change(screen.getByTestId('org-search-input'), { target: { value: 'Ex' } });
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(screen.getByTestId('tech-banner').textContent).toContain(NO_CONNECTION));
    expect(sent.some((url) => url.includes('from-email'))).toBe(false);
    await waitFor(() => expect(screen.getByTestId('org-search-error').textContent).toBe(NO_CONNECTION));

    // The pane signs in by itself when the connection is back, and the next poll works.
    answers['orgs/search'] = () => json({ orgs: [] });
    renewed = { persona: 'tech', accessToken: 'tok-2', expiresInSeconds: 3600, user: session.user, partner: session.partner };
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.queryByTestId('tech-banner')).toBeNull();
    expect(screen.queryByTestId('time-read-error')).toBeNull();
    expect(screen.queryByTestId('org-search-error')).toBeNull();
  });

  it('another error does not go with a request that works', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers['from-email'] = () => json({ error: 'forbidden' }, 403);
    render(<TechPane session={session} />);
    fireEvent.click(await screen.findByTestId('create-ticket-button'));
    fireEvent.click(screen.getByTestId('create-ticket-submit'));
    await waitFor(() => expect(screen.getByTestId('tech-banner').textContent).toContain('You may not create tickets'));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByTestId('tech-banner')).toBeTruthy();
  });

  it('a refused request whose sign-in cannot be renewed is no doubt about the outcome', async () => {
    // The server answers 401, and the silent renewal finds no Microsoft
    // account here: an error of its own kind.
    answers['from-email'] = () => json({ error: 'unauthorized' }, 401);
    const err: unknown = await createTicketFromEmail({} as FromEmailRequest).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(isOutcomeUnknown(err)).toBe(false);
    expect(describeError(err, { failed: 'x', unknown: 'y' })).toBe(SIGNED_OUT);
  });

  it('a second try that gets no answer stays "not known"', async () => {
    const err = new TypeError('Failed to fetch');
    answers['from-email'] = () => { throw err; };
    await expect(createTicketFromEmail({} as FromEmailRequest)).rejects.toBe(err);
  });
});
