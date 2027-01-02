import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAssistLive, type AssistLiveTicket } from './useAssistLive';
import { fetchWithAuth } from '../../stores/auth';

import { resetTicketSessionStoreForTests, useTicketSessionStore } from '../../stores/ticketSessionStore';

vi.mock('../../stores/auth', async importOriginal => ({
  ...await importOriginal<typeof import('../../stores/auth')>(), fetchWithAuth: vi.fn(),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

function res(status: number, body: unknown = null, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}
const okPut = (expiresInMs = 45_000, previous: { name: string } | null = null) => res(200, { claimId: 'c1', live: { name: 'Sam' }, previous, expiresInMs });
const assistTicket = (id = 'tk-1', overrides: Partial<AssistLiveTicket> = {}): AssistLiveTicket => ({
  id,
  orgId: 'org', subject: 'Help', deviceId: null, deviceHostname: null, internalNumber: 'T1',
  status: 'open',
  assist: { entryPoint: 'form', wantsPerson: false, blocking: false, ownerDisplayName: 'Pat', deviceHostname: null, contactHint: null, hasConversation: false },
  ...overrides,
} as AssistLiveTicket);

type Call = { url: string; method: string; keepalive?: boolean };
let calls: Call[] = [];
/** Answers each PUT from `puts` in order (the last answer repeats); DELETE is 204. */
function mockPresence(puts: Array<Response | ((init?: RequestInit) => Promise<Response>)> = [okPut()]) {
  let i = 0;
  fetchMock.mockImplementation(async (input, init) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(input), method, keepalive: (init as RequestInit | undefined)?.keepalive });
    if (method === 'PUT') {
      const next = puts[Math.min(i, puts.length - 1)];
      i += 1;
      return typeof next === 'function' ? next(init as RequestInit | undefined) : next;
    }
    if (method === 'DELETE') return res(204);
    return res(200, {});
  });
}
const puts = () => calls.filter((c) => c.method === 'PUT');
const deletes = () => calls.filter((c) => c.method === 'DELETE');

function setup(ticket: AssistLiveTicket | null = assistTicket(), ticketId = ticket?.id ?? 'tk-1') {
  const reloadFeed = vi.fn().mockResolvedValue(undefined);
  const reloadTicket = vi.fn();
  const hook = renderHook(
    (props: { ticketId: string; ticket: AssistLiveTicket | null }) => useAssistLive({ ...props, reloadFeed, reloadTicket }),
    { initialProps: { ticketId, ticket } },
  );
  return { ...hook, reloadFeed, reloadTicket };
}

async function joinNow(result: { current: ReturnType<typeof useAssistLive> }) {
  await act(async () => { await result.current.join(); });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  calls = [];
  resetTicketSessionStoreForTests();
});
afterEach(() => {
  resetTicketSessionStoreForTests();
  vi.useRealTimers();
});

describe('useAssistLive', () => {
  it('is available only on an Assist ticket that is not closed', () => {
    expect(setup(assistTicket()).result.current.available).toBe(true);
    expect(setup(assistTicket('tk-1', { assist: null })).result.current.available).toBe(false);
    expect(setup(assistTicket('tk-1', { status: 'closed' })).result.current.available).toBe(false);
    // A ticket still showing while the next one loads is not the one asked about.
    expect(setup(assistTicket('tk-1'), 'tk-2').result.current.available).toBe(false);
  });

  it('the ticket closing while joined ends the joined state', async () => {
    mockPresence();
    const { result, rerender } = setup();
    await joinNow(result);
    rerender({ ticketId: 'tk-1', ticket: assistTicket('tk-1', { status: 'closed' }) });
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('ticket_closed');
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a refused join toasts once and stays out', async () => {
    mockPresence([res(409, { code: 'ticket_closed', error: 'Ticket is closed' })]);
    const { result, reloadTicket } = setup();
    await joinNow(result);
    expect(result.current.joined).toBe(false);
    expect(result.current.joining).toBe(false);
    expect(reloadTicket).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0]).toMatchObject({ type: 'error' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the ticket losing its Assist request while joined ends with one DELETE', async () => {
    mockPresence();
    const { result, rerender } = setup();
    await joinNow(result);
    rerender({ ticketId: 'tk-1', ticket: assistTicket('tk-1', { assist: null }) });
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('not_assist_ticket');
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reflects a refused join, explicit takeover, carry and leave', async () => {
    mockPresence([res(409, { code: 'presence_held', live: { name: 'Sam' } }), okPut(45000, { name: 'Sam' })]);
    const { result, reloadTicket } = setup();
    await joinNow(result);
    expect(result.current.heldBy).toBe('Sam');
    // Held is an answer, not a changed ticket: the page is not reloaded.
    expect(reloadTicket).not.toHaveBeenCalled();
    await act(() => result.current.takeOver());
    expect(puts().map(c => c.url)).toEqual(['/tickets/tk-1/assist-presence?client=web', '/tickets/tk-1/assist-presence?client=web&takeover=1']);
    expect(result.current.joined).toBe(true);
    expect(result.current.tookOverFrom).toBe('Sam');
    act(() => result.current.keepOpen());
    expect(result.current.carried).toBe(true);
    await act(() => result.current.leave());
    expect(result.current.joined).toBe(false);
    expect(deletes()).toHaveLength(1);
  });

  it('keeps the claim separate from the prompt on a second ticket until switching', async () => {
    const other = { id: 'tk-1', number: 'T1' };
    mockPresence([okPut(), res(409, { code: 'live_elsewhere', ticket: other }), okPut()]);
    const first = setup();
    const second = setup(assistTicket('tk-2'));
    await joinNow(first.result);
    await joinNow(second.result);
    expect(first.result.current.joined).toBe(true);
    expect(first.result.current.elsewhere).toBeNull();
    expect(second.result.current.joined).toBe(false);
    expect(second.result.current.elsewhere).toEqual(other);
    await act(() => second.result.current.switchHere());
    expect(puts().at(-1)?.url).toBe('/tickets/tk-2/assist-presence?client=web&switch=1');
    expect(second.result.current.joined).toBe(true);
    expect(first.result.current.joined).toBe(false);
    expect(deletes()).toHaveLength(0);
  });

  it('does not reload a new ticket for a refusal on the old one', async () => {
    let resolve!: (response: Response) => void;
    mockPresence([() => new Promise<Response>(done => { resolve = done; })]);
    const { result, rerender, reloadTicket } = setup();
    let joining!: Promise<void>;
    act(() => { joining = result.current.join(); });
    rerender({ ticketId: 'tk-2', ticket: assistTicket('tk-2') });
    await act(async () => {
      resolve(res(409, { code: 'presence_held', live: { name: 'Sam' } }));
      await joining;
    });
    expect(result.current.heldBy).toBeNull();
    expect(reloadTicket).not.toHaveBeenCalled();
  });

  it('reflects joining and ended states only for the ticket they concern', () => {
    const { result } = setup();
    const live = { ...useTicketSessionStore.getState().live, ticketId: 'tk-1' };
    act(() => useTicketSessionStore.setState({ live: { ...live, phase: 'joining' } }));
    expect(result.current.joining).toBe(true);
    act(() => useTicketSessionStore.setState({ live: { ...live, phase: 'ended', end: 'presence_taken', holderName: 'Alex' } }));
    expect(result.current.error).toBe('presence_taken');
    expect(result.current.takenBy).toBe('Alex');
    act(() => useTicketSessionStore.setState({ live: { ...live, ticketId: 'other', phase: 'ended', end: 'presence_moved' } }));
    expect(result.current.error).toBeNull();
    expect(result.current.takenBy).toBeNull();
  });
});
