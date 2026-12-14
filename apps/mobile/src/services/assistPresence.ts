import { coreRequest, type ApiError } from './api';

export type PresenceResult =
  | { ok: true; claimId: string; liveName: string; previousName: string | null; expiresInMs: number }
  | { ok: false; code: 'presence_held'; liveName: string }
  | { ok: false; code: 'live_elsewhere'; ticketId: string | null; ticketNumber: string | null }
  | { ok: false; code: 'presence_moved' | 'presence_taken' | 'ticket_closed' | 'not_assist_ticket' | 'unavailable' | 'error'; liveName?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function refusal(error: unknown): PresenceResult {
  const { statusCode, body } = (error ?? {}) as Partial<ApiError>;
  if (statusCode === 503 && body?.code === 'presence_unavailable') {
    return { ok: false, code: 'unavailable' };
  }
  if (statusCode === 409 && body) {
    const { code, live, ticket } = body;
    switch (code) {
      case 'presence_held':
      case 'presence_moved':
      case 'presence_taken':
        if (isRecord(live) && typeof live.name === 'string') {
          return { ok: false, code, liveName: live.name };
        }
        break;
      case 'live_elsewhere':
        if (ticket === null) return { ok: false, code, ticketId: null, ticketNumber: null };
        if (isRecord(ticket) && typeof ticket.id === 'string' && typeof ticket.number === 'string') {
          return { ok: false, code, ticketId: ticket.id, ticketNumber: ticket.number };
        }
        break;
      case 'ticket_closed':
      case 'not_assist_ticket':
        return { ok: false, code };
    }
  }
  return { ok: false, code: 'error' };
}

function endpoint(ticketId: string) {
  return `/tickets/${encodeURIComponent(ticketId)}/assist-presence?`;
}

async function put(ticketId: string, query: string): Promise<PresenceResult> {
  try {
    const { claimId, live, previous, expiresInMs } = await coreRequest<{
      claimId: string; live: { name: string }; previous: { name: string } | null; expiresInMs: number;
    }>(endpoint(ticketId) + query, { method: 'PUT' });
    if (!claimId || typeof claimId !== 'string' || typeof live?.name !== 'string'
      || typeof expiresInMs !== 'number' || (previous !== null && typeof previous?.name !== 'string')) {
      return { ok: false, code: 'error' };
    }
    return { ok: true, claimId, liveName: live.name, previousName: previous?.name ?? null, expiresInMs };
  } catch (error) {
    return refusal(error);
  }
}

export function joinPresence(ticketId: string, opts?: { takeover?: boolean; switchTicket?: boolean }) {
  let query = 'client=mobile';
  if (opts?.takeover) query += '&takeover=1';
  if (opts?.switchTicket) query += '&switch=1';
  return put(ticketId, query);
}

export function renewPresence(ticketId: string, claimId: string) {
  return put(ticketId, 'renew=1&claim=' + encodeURIComponent(claimId));
}

export async function leavePresence(ticketId: string, claimId: string): Promise<void> {
  await coreRequest(endpoint(ticketId) + 'claim=' + encodeURIComponent(claimId), { method: 'DELETE' });
}
