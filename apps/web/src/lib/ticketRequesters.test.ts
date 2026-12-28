import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../stores/auth';
import { requesterLabel, useTicketRequesters } from './ticketRequesters';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Reads both lists of an organization and waits until each has an answer. */
async function read(orgId = 'org-1') {
  const hook = renderHook(({ id }: { id: string | null }) => useTicketRequesters(id), { initialProps: { id: orgId as string | null } });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await act(async () => { await Promise.allSettled(fetchMock.mock.results.map((r) => r.value)); });
  return hook;
}

describe('ticket requester choices', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('keeps portal choices and distinct contacts sharing an email without requesting another page', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).startsWith('/tickets/requesters')) {
        return response({ data: [{ id: 'login-1', name: 'Login', email: 'shared@example.com' }] });
      }
      return response({ data: [
        { id: 'person-1', name: 'Contact 1', email: 'shared@example.com' },
        { id: 'person-2', name: 'Contact 2', email: 'shared@example.com' },
      ], pagination: { total: 3000 } });
    });
    const { result } = await read();
    await waitFor(() => expect(result.current.options).toHaveLength(3));
    const { options } = result.current;
    expect(result.current.failures).toEqual([]);
    expect(options.map((option) => option.id)).toEqual(['login-1', 'contact:person-1', 'contact:person-2']);
    expect(options[1]?.contactId).toBe('person-1');
    expect(fetchMock).toHaveBeenCalledWith(
      '/orgs/organizations/org-1/contacts?page=1&limit=100',
      expect.objectContaining({ orgIdOverride: 'org-1' }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds contact options even if the server ignores the page size', async () => {
    fetchMock.mockImplementation(async (url) => String(url).startsWith('/tickets/requesters')
      ? response({ data: [] })
      : response({ data: Array.from({ length: 3000 }, (_, i) => ({ id: `person-${i}`, name: `Person ${i}`, email: null })), pagination: { total: 3000 } }));
    const { result } = await read();
    await waitFor(() => expect(result.current.options).toHaveLength(100));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([[403, 'forbidden', false], [500, 'error', true]] as const)('keeps portal users and names the contacts as missing (%s)', async (status, kind, retryable) => {
    fetchMock.mockImplementation(async (url) => String(url).startsWith('/tickets/requesters')
      ? response({ data: [{ id: 'login-1', name: 'Login', email: 'login@example.com' }] })
      : response({ error: 'Unavailable' }, status));
    const { result } = await read();
    await waitFor(() => expect(result.current.failures).toHaveLength(1));
    expect(result.current.options.map((option) => option.id)).toEqual(['login-1']);
    expect(result.current.failures[0]).toMatchObject({ source: 'contacts', error: { kind, retryable } });
    expect(console.warn).toHaveBeenCalled();
  });

  it('retains contacts when the portal list is malformed', async () => {
    fetchMock.mockImplementation(async (url) => String(url).startsWith('/tickets/requesters')
      ? response({ success: true })
      : response({ data: [{ id: 'person-1', name: null, email: null, phone: '555-0100' }], pagination: { total: 1 } }));
    const { result } = await read();
    await waitFor(() => expect(result.current.options).toHaveLength(1));
    const { options } = result.current;
    expect(result.current.failures.map((f) => f.source)).toEqual(['portalUsers']);
    expect(requesterLabel(options[0]!)).toBe('555-0100');
    expect(console.warn).toHaveBeenCalled();
  });

  it('retries only the list that failed, after a request that got no answer', async () => {
    let down = true;
    fetchMock.mockImplementation(async (url) => {
      if (!String(url).startsWith('/tickets/requesters')) return response({ data: [], pagination: { total: 0 } });
      if (down) throw new TypeError('Failed to fetch');
      return response({ data: [{ id: 'login-1', name: 'Login', email: null }] });
    });
    const { result } = await read();
    await waitFor(() => expect(result.current.failures.map((f) => f.source)).toEqual(['portalUsers']));
    down = false;
    fetchMock.mockClear();
    await act(async () => { await result.current.retry('portalUsers'); });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/tickets/requesters?orgId=org-1']);
    expect(result.current.failures).toEqual([]);
    expect(result.current.options.map((o) => o.id)).toEqual(['login-1']);
  });

  it('never shows the requesters of an organization that is no longer chosen', async () => {
    let releaseFirst!: (r: Response) => void;
    fetchMock.mockImplementation((url) => {
      const path = String(url);
      if (path === '/tickets/requesters?orgId=org-1') return new Promise<Response>((resolve) => { releaseFirst = resolve; });
      if (path === '/tickets/requesters?orgId=org-2') return Promise.resolve(response({ data: [{ id: 'second', name: 'Second', email: null }] }));
      return Promise.resolve(response({ data: [], pagination: { total: 0 } }));
    });
    const { result, rerender } = renderHook(({ id }: { id: string | null }) => useTicketRequesters(id), { initialProps: { id: 'org-1' as string | null } });
    await waitFor(() => expect(releaseFirst).toBeDefined());
    rerender({ id: 'org-2' });
    await waitFor(() => expect(result.current.options.map((o) => o.id)).toEqual(['second']));
    await act(async () => { releaseFirst(response({ data: [{ id: 'first', name: 'First', email: null }] })); });
    expect(result.current.options.map((o) => o.id)).toEqual(['second']);
  });
});
