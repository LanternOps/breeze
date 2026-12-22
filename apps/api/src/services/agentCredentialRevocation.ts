/**
 * The credential revocation channel: the message every API process's
 * routes/agentWs.ts receiver applies (closing only a socket admitted by one of
 * the hashes), and its publisher.
 *
 * Moved out of routes/agentWs.ts unchanged (#13656 W2c) so that
 * services/agentRouting.ts publishes on every role, as the direct callers did
 * on main, without loading the socket module (a worker-role process must never
 * reach it: services/workerEntrypointClosure.contract.test.ts). routes/agentWs.ts
 * re-exports `publishAgentCredentialRevocation` and the types, and subscribes.
 */
import { getRedis } from './redis';
import { captureException } from './sentry';

export const AGENT_CREDENTIAL_REVOKED_CHANNEL = 'agent-credential:revoked';

/**
 * The close codes a revocation may ask for: 4001 (a credential denial, the
 * default) or 4040 (reconnect at once). routes/agentWs.ts names them
 * AGENT_CREDENTIAL_DENIED_CLOSE_CODE and AGENT_IDENTITY_CHANGED_CLOSE_CODE.
 */
const AGENT_CREDENTIAL_REVOCATION_CLOSE_CODES: ReadonlySet<number> = new Set([4001, 4040]);
const AGENT_CREDENTIAL_REVOCATION_REASON_MAX = 120;

export type AgentCredentialRevocation = {
  agentId: string;
  revokedTokenHashes: string[];
  /** Default 4001. Anything but 4001/4040 is ignored by every receiver. */
  closeCode?: 4001 | 4040;
  /** Default 'Agent credentials revoked'; at most 120 characters. */
  closeReason?: string;
};

export function parseAgentCredentialRevocation(msg: unknown): AgentCredentialRevocation | null {
  let parsed: unknown = msg;
  if (typeof msg === 'string') {
    try {
      parsed = JSON.parse(msg);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { agentId, revokedTokenHashes, closeCode, closeReason } = parsed as Record<string, unknown>;
  if (typeof agentId !== 'string' || !Array.isArray(revokedTokenHashes)) return null;
  const hashes = revokedTokenHashes.filter(
    (value): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
  );
  if (hashes.length === 0) return null;
  const event: AgentCredentialRevocation = { agentId, revokedTokenHashes: [...new Set(hashes)] };
  if (typeof closeCode === 'number' && AGENT_CREDENTIAL_REVOCATION_CLOSE_CODES.has(closeCode)) {
    event.closeCode = closeCode as 4001 | 4040;
    if (typeof closeReason === 'string' && closeReason.length > 0 && closeReason.length <= AGENT_CREDENTIAL_REVOCATION_REASON_MAX) {
      event.closeReason = closeReason;
    }
  }
  return event;
}

export type AgentCredentialRevocationPublishResult = 'published' | 'unavailable' | 'failed';

/** Broadcast hashes invalidated by a committed reset/re-enrollment. */
export async function publishAgentCredentialRevocation(
  event: AgentCredentialRevocation,
): Promise<AgentCredentialRevocationPublishResult> {
  const parsed = parseAgentCredentialRevocation(event);
  if (!parsed) return 'unavailable';
  const redis = getRedis();
  if (!redis || typeof redis.publish !== 'function') return 'unavailable';
  try {
    await redis.publish(AGENT_CREDENTIAL_REVOKED_CHANNEL, JSON.stringify(parsed));
    return 'published';
  } catch (error) {
    console.error('[AgentWs] Failed to publish credential revocation:', error);
    captureException(error instanceof Error ? error : new Error(String(error)));
    return 'failed';
  }
}
