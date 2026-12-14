import type { WakeFailureCode } from './wakeOnLan';

/**
 * HTTP status for a refused/failed wake. WAKE_LOOKUP_FAILED is a transient
 * policy-lookup failure (nothing was attempted), so it is a retryable 503;
 * TENANT_INACTIVE answers 409 like every other refusal of a command for a
 * device of a tenant that is not active; every other code is a precondition
 * failure (412).
 */
export function wakeFailureStatus(code: WakeFailureCode): 409 | 412 | 503 {
  if (code === 'WAKE_LOOKUP_FAILED') return 503;
  if (code === 'TENANT_INACTIVE') return 409;
  return 412;
}
