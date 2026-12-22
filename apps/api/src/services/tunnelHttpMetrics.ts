/**
 * Network Proxy outcome counter by mode (spec 2026-10-06 §9: auth failures,
 * admission refusals and dispatch failures by mode). Leaf module: prom-client
 * plus the shared registry only, so either route file can import it.
 */
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

export const TUNNEL_HTTP_REQUESTS_METRIC = 'tunnel_http_requests_total';

export const TUNNEL_HTTP_MODES = ['path', 'host'] as const;
export type TunnelHttpMode = (typeof TUNNEL_HTTP_MODES)[number];

export const TUNNEL_HTTP_OUTCOMES = [
  'proxied',
  'auth_failed',
  'admission_refused',
  'gate_denied',
  'rate_limited',
  'budget_unavailable',
  // This process cannot yet prove that it holds the agent socket a ticket names
  // (503, #13656 W3a1). Not auth_failed: nothing is wrong with the bearer.
  'owner_unavailable',
  // A full tunnel's wait queue (#11464): at its depth, or the bounded wait ran out.
  // Kept apart from rate_limited so a saturated or slow device reads differently
  // from a user spending a budget.
  'queue_full',
  'queue_timeout',
  // The client disconnected while the request waited for a tunnel slot (#11464).
  'client_aborted',
  'dispatch_failed',
  'host_rejected',
  'internal_error',
] as const;
export type TunnelHttpOutcome = (typeof TUNNEL_HTTP_OUTCOMES)[number];

const tunnelHttpRequests: Counter<'mode' | 'outcome'> =
  (metricsRegistry.getSingleMetric(TUNNEL_HTTP_REQUESTS_METRIC) as Counter<'mode' | 'outcome'> | undefined)
  ?? new Counter({
    name: TUNNEL_HTTP_REQUESTS_METRIC,
    help: 'Network Proxy requests by mode (path|host) and outcome',
    labelNames: ['mode', 'outcome'] as const,
    registers: [metricsRegistry],
  });

// Pre-seed every series at 0 so rate()/alerts see a zero, not an absent series.
for (const mode of TUNNEL_HTTP_MODES) {
  for (const outcome of TUNNEL_HTTP_OUTCOMES) tunnelHttpRequests.inc({ mode, outcome }, 0);
}

export function recordTunnelHttpOutcome(mode: TunnelHttpMode, outcome: TunnelHttpOutcome): void {
  tunnelHttpRequests.inc({ mode, outcome });
}

/**
 * Device HTML/CSS bodies above the rewrite size bound (routes/tunnelHttpRewriteBody.ts),
 * by mode and by what happened: passed through unrewritten, or refused with 502.
 */
export const TUNNEL_HTTP_REWRITE_OVERSIZE_METRIC = 'tunnel_http_rewrite_oversize_total';

export const TUNNEL_HTTP_REWRITE_OVERSIZE_ACTIONS = ['passthrough', 'refuse'] as const;
export type TunnelHttpRewriteOversizeAction = (typeof TUNNEL_HTTP_REWRITE_OVERSIZE_ACTIONS)[number];

const tunnelHttpRewriteOversize: Counter<'mode' | 'action'> =
  (metricsRegistry.getSingleMetric(TUNNEL_HTTP_REWRITE_OVERSIZE_METRIC) as Counter<'mode' | 'action'> | undefined)
  ?? new Counter({
    name: TUNNEL_HTTP_REWRITE_OVERSIZE_METRIC,
    help: 'Network Proxy HTML/CSS bodies above the rewrite size bound, by mode and action (passthrough|refuse)',
    labelNames: ['mode', 'action'] as const,
    registers: [metricsRegistry],
  });

for (const mode of TUNNEL_HTTP_MODES) {
  for (const action of TUNNEL_HTTP_REWRITE_OVERSIZE_ACTIONS) tunnelHttpRewriteOversize.inc({ mode, action }, 0);
}

export function recordTunnelRewriteOversize(mode: TunnelHttpMode, action: TunnelHttpRewriteOversizeAction): void {
  tunnelHttpRewriteOversize.inc({ mode, action });
}
