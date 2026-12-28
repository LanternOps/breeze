import {
  ASSIST_START_REFUSALS,
  type AssistRecipientsResponse,
  type AssistRequestStartResult,
  type AssistStartRefusal,
} from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { i18n } from '@/lib/i18n';
import { ActionError, runAction } from '@/lib/runAction';

export async function getAssistRecipients(deviceId: string): Promise<AssistRecipientsResponse> {
  const response = await fetchWithAuth(`/devices/${encodeURIComponent(deviceId)}/assist-recipients`);
  if (!response.ok) throw new ActionError(response.statusText, response.status);
  return response.json();
}

type Refusal = AssistStartRefusal | 'nonce_conflict';

function refusal(status: number, body: unknown): Refusal | undefined {
  if (status !== 409 && status !== 429) return;
  const token = (body as { error?: unknown } | null)?.error;
  if (token === 'nonce_conflict') return token;
  return ASSIST_START_REFUSALS.find(reason => reason === token);
}

export async function startAssistRequest(
  deviceId: string,
  body: { recipientRef: string; subject: string; message: string; clientNonce: string },
): Promise<{ ok: true; result: AssistRequestStartResult } | { ok: false; reason: Refusal }> {
  const errorFallback = i18n.t('devices:endpointMessages.errors.send_failed');
  try {
    const result = await runAction<AssistRequestStartResult>({
      request: () => fetchWithAuth(`/devices/${encodeURIComponent(deviceId)}/assist-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      errorFallback,
      friendly: () => errorFallback,
      suppressErrorToast: (status, _, data) => {
        const reason = refusal(status, data);
        return !!reason && reason !== 'nonce_conflict';
      },
    });
    return { ok: true, result };
  } catch (err) {
    if (err instanceof ActionError) {
      const reason = refusal(err.status, err.body);
      if (reason) return { ok: false, reason };
    }
    throw err;
  }
}
