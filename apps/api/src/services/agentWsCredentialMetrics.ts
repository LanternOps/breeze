/**
 * Agent WebSocket credential-lease series (#8838).
 *
 * A DB pool stall once closed hundreds of healthy agent sockets at the same
 * instant because the lease re-check treated "could not ask" as "denied". These
 * series make the two distinguishable in Prometheus: re-check outcomes by
 * result, and credential-driven closes by reason.
 *
 * LEAF: `prom-client` and `metricsRegistry` are the only imports, matching
 * `services/clusterCacheMetrics.ts`.
 */
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

export type AgentWsCredentialRecheckResult = 'authorized' | 'denied' | 'identity_changed' | 'unknown';
/**
 * `identity_changed` (#8318 §6.4, F5) is a reconnect (4040), not a credential
 * failure: the device moved org/site under a live socket. Its own label keeps
 * it out of the `denied` series an alert on credential denials watches.
 * `superseded` (#13656 W2a, 4042) is not a credential close either: a newer
 * socket for the agent holds its presence lease, so this one closed itself.
 */
export type AgentWsCredentialCloseReason = 'denied' | 'unverified_grace_expired' | 'revoked' | 'identity_changed' | 'superseded';

export const AGENT_WS_CREDENTIAL_RECHECK_METRIC = 'breeze_agent_ws_credential_recheck_total';
export const AGENT_WS_CLOSED_METRIC = 'breeze_agent_ws_closed_total';

function existing<T>(name: string): T | undefined {
  return metricsRegistry.getSingleMetric(name) as T | undefined;
}

const recheckTotal: Counter<'result'> =
  existing<Counter<'result'>>(AGENT_WS_CREDENTIAL_RECHECK_METRIC)
  ?? new Counter({
    name: AGENT_WS_CREDENTIAL_RECHECK_METRIC,
    help: 'Agent WS credential lease DB re-checks by outcome; a re-check that exceeds its bounded wait counts as unknown (#8838)',
    labelNames: ['result'],
    registers: [metricsRegistry],
  });

const closedTotal: Counter<'reason'> =
  existing<Counter<'reason'>>(AGENT_WS_CLOSED_METRIC)
  ?? new Counter({
    name: AGENT_WS_CLOSED_METRIC,
    help: 'Agent WS sockets closed by the server, by reason: credential lease or revocation (#8838), or a presence lease superseded by a newer socket (#13656 W2a)',
    labelNames: ['reason'],
    registers: [metricsRegistry],
  });

/**
 * #13656 W2a: a failed `online` write is survivable (the next pong or heartbeat
 * writes again), so its callers swallow it; this series is how a write that
 * fails on every call is noticed.
 */
export type AgentWsOnlineWrite = 'open' | 'repair' | 'heartbeat';
export const AGENT_WS_ONLINE_WRITE_FAILURES_METRIC = 'breeze_agent_ws_online_write_failures_total';
const onlineWriteFailuresTotal: Counter<'write'> =
  existing<Counter<'write'>>(AGENT_WS_ONLINE_WRITE_FAILURES_METRIC)
  ?? new Counter({
    name: AGENT_WS_ONLINE_WRITE_FAILURES_METRIC,
    help: 'Agent WS device online writes that failed, by write: socket open, repair after a presence lease was re-created, or heartbeat frame (#13656 W2a)',
    labelNames: ['write'],
    registers: [metricsRegistry],
  });

// Pre-seed every series at 0 so rate()/alerts see a zero, not an absent series.
for (const result of ['authorized', 'denied', 'identity_changed', 'unknown'] as const) recheckTotal.inc({ result }, 0);
for (const reason of ['denied', 'unverified_grace_expired', 'revoked', 'identity_changed', 'superseded'] as const) closedTotal.inc({ reason }, 0);

for (const write of ['open', 'repair', 'heartbeat'] as const) onlineWriteFailuresTotal.inc({ write }, 0);

export function recordAgentWsOnlineWriteFailure(write: AgentWsOnlineWrite): void {
  onlineWriteFailuresTotal.inc({ write });
}

export function recordAgentWsCredentialRecheck(result: AgentWsCredentialRecheckResult): void {
  recheckTotal.inc({ result });
}

export function recordAgentWsCredentialClose(reason: AgentWsCredentialCloseReason): void {
  closedTotal.inc({ reason });
}
