import { fetchWithAuth } from '@/stores/auth';

// Several API processes may run behind one origin; a request that has to reach
// the agent's socket can land on one that does not hold it. That process answers
// 409 AGENT_ON_OTHER_SLOT with the prefix of the right one, and we repeat the
// request once under it. Contract: apps/api/src/services/apiSlots.ts, section 6.

const SLOT_URL = /^\/i\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** The prefix when `value` is exactly `/i/<slot>`, otherwise ''. */
export function parseSlotUrl(value: unknown): string {
  return typeof value === 'string' && SLOT_URL.test(value) ? value : '';
}

export async function fetchFromAgentOwner(path: string, options?: Parameters<typeof fetchWithAuth>[1]): Promise<Response> {
  const res = options === undefined ? await fetchWithAuth(path) : await fetchWithAuth(path, options);
  if (res.status !== 409) return res;

  let slotUrl = '';
  try {
    const body = (await res.clone().json()) as { code?: unknown; slotUrl?: unknown } | null;
    if (body?.code === 'AGENT_ON_OTHER_SLOT') slotUrl = parseSlotUrl(body.slotUrl);
  } catch {
    return res;
  }
  if (!slotUrl) return res;

  // One repeat only; its answer is final.
  return fetchWithAuth(`${slotUrl}/api/v1${path}`, options);
}
