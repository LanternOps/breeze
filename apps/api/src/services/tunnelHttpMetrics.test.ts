import { describe, expect, it } from 'vitest';
import { metricsRegistry } from './metricsRegistry';
import {
  TUNNEL_HTTP_REQUESTS_METRIC,
  TUNNEL_HTTP_REWRITE_OVERSIZE_METRIC,
  recordTunnelHttpOutcome,
  recordTunnelRewriteOversize,
} from './tunnelHttpMetrics';

async function value(mode: string, outcome: string): Promise<number | undefined> {
  const metric = await metricsRegistry.getSingleMetric(TUNNEL_HTTP_REQUESTS_METRIC)?.get();
  return metric?.values.find((v) => v.labels.mode === mode && v.labels.outcome === outcome)?.value;
}

describe('tunnel_http_requests_total', () => {
  it('is pre-seeded at zero for every mode × outcome and counts by mode', async () => {
    expect(TUNNEL_HTTP_REQUESTS_METRIC).toBe('tunnel_http_requests_total');
    expect(await value('host', 'admission_refused')).toBe(0);
    expect(await value('path', 'dispatch_failed')).toBe(0);
    recordTunnelHttpOutcome('host', 'proxied');
    recordTunnelHttpOutcome('host', 'proxied');
    recordTunnelHttpOutcome('path', 'auth_failed');
    expect(await value('host', 'proxied')).toBe(2);
    expect(await value('path', 'auth_failed')).toBe(1);
    expect(await value('path', 'proxied')).toBe(0);
  });
});

describe('tunnel_http_rewrite_oversize_total', () => {
  async function oversize(mode: string, action: string): Promise<number | undefined> {
    const metric = await metricsRegistry.getSingleMetric(TUNNEL_HTTP_REWRITE_OVERSIZE_METRIC)?.get();
    return metric?.values.find((v) => v.labels.mode === mode && v.labels.action === action)?.value;
  }

  it('is pre-seeded at zero for every mode × action and counts by mode and action', async () => {
    expect(TUNNEL_HTTP_REWRITE_OVERSIZE_METRIC).toBe('tunnel_http_rewrite_oversize_total');
    expect(await oversize('path', 'passthrough')).toBe(0);
    expect(await oversize('host', 'refuse')).toBe(0);
    recordTunnelRewriteOversize('path', 'passthrough');
    recordTunnelRewriteOversize('host', 'refuse');
    recordTunnelRewriteOversize('host', 'refuse');
    expect(await oversize('path', 'passthrough')).toBe(1);
    expect(await oversize('host', 'refuse')).toBe(2);
    expect(await oversize('host', 'passthrough')).toBe(0);
  });
});
