import { ApiError, coreRequest } from './api';

export type AssistStartRefusal =
  | 'requests_off' | 'messaging_off' | 'agent_unsupported' | 'no_recipient'
  | 'recipient_changed' | 'no_permission' | 'rate_limited' | 'device_unreachable';

export interface AssistRecipient {
  ref: string;
  displayName: string;
  signedInNow?: boolean;
  openRequests: { ticketId: string; number: string; subject: string }[];
}

export interface AssistRecipients {
  available: boolean;
  reason?: AssistStartRefusal;
  recipients: AssistRecipient[];
}

export interface StartBody {
  recipientRef: string;
  subject: string;
  message: string;
  clientNonce: string;
}

export type StartFailure =
  | { ok: false; reason: AssistStartRefusal }
  | { ok: false; reason: 'nonce_conflict' }
  | { ok: false; reason: 'human_session_required' }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'network' | 'error'; message?: string };

export async function getAssistRecipients(deviceId: string): Promise<AssistRecipients> {
  const body = await coreRequest<AssistRecipients>(`/devices/${encodeURIComponent(deviceId)}/assist-recipients`);
  if (!body || typeof body !== 'object' || typeof body.available !== 'boolean' || !Array.isArray(body.recipients)) {
    throw new ApiError({ code: 'bad_response', message: 'Invalid account response.' });
  }
  return body;
}

export function startFailure(error: unknown): StartFailure {
  const { statusCode, body } = (error ?? {}) as Partial<ApiError>;
  const reason = body?.error;
  if (!statusCode) return { ok: false, reason: 'network' };
  if (statusCode >= 500) return { ok: false, reason: 'error' };
  if (statusCode === 404) return { ok: false, reason: 'not_found' };
  if (statusCode === 403) {
    return { ok: false, reason: reason === 'human_session_required' ? reason : 'no_permission' };
  }
  if (statusCode === 429) return { ok: false, reason: 'rate_limited' };
  if (statusCode === 409) {
    switch (reason) {
      case 'requests_off':
      case 'messaging_off':
      case 'agent_unsupported':
      case 'recipient_changed':
      case 'device_unreachable':
      case 'nonce_conflict':
        return { ok: false, reason };
    }
  }
  // Ticket rules supply a sentence in error, even when a separate code is present.
  return typeof reason === 'string' && reason.trim()
    ? { ok: false, reason: 'error', message: reason }
    : { ok: false, reason: 'error' };
}

export async function startAssistRequest(deviceId: string, body: StartBody): Promise<
  { ok: true; ticketId: string; ticketNumber: string } | StartFailure
> {
  try {
    const { ticketId, ticketNumber } = await coreRequest<{ ticketId: string; ticketNumber: string }>(
      `/devices/${encodeURIComponent(deviceId)}/assist-requests`,
      { method: 'POST', body: JSON.stringify(body) },
    );
    if (!ticketId || !ticketNumber) return { ok: false, reason: 'error' };
    return { ok: true, ticketId, ticketNumber };
  } catch (error) {
    return startFailure(error);
  }
}
