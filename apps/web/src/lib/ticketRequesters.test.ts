import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../stores/auth';
import { loadTicketRequesters, requesterLabel } from './ticketRequesters';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('ticket requester choices', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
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
    const options = await loadTicketRequesters('org-1');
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
    expect(await loadTicketRequesters('org-1')).toHaveLength(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([403, 500])('retains portal users when contacts cannot be read (%s)', async (status) => {
    fetchMock.mockImplementation(async (url) => String(url).startsWith('/tickets/requesters')
      ? response({ data: [{ id: 'login-1', name: 'Login', email: 'login@example.com' }] })
      : response({ error: 'Unavailable' }, status));
    expect((await loadTicketRequesters('org-1')).map((option) => option.id)).toEqual(['login-1']);
    expect(console.warn).toHaveBeenCalled();
  });

  it('retains contacts when the portal list is malformed', async () => {
    fetchMock.mockImplementation(async (url) => String(url).startsWith('/tickets/requesters')
      ? response({ success: true })
      : response({ data: [{ id: 'person-1', name: null, email: null, phone: '555-0100' }], pagination: { total: 1 } }));
    const options = await loadTicketRequesters('org-1');
    expect(options).toHaveLength(1);
    expect(requesterLabel(options[0]!)).toBe('555-0100');
    expect(console.warn).toHaveBeenCalled();
  });
});
