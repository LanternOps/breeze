import { afterEach, describe, expect, it, vi } from 'vitest';

const { oversizeMetricMock } = vi.hoisted(() => ({ oversizeMetricMock: vi.fn() }));
vi.mock('../services/tunnelHttpMetrics', () => ({ recordTunnelRewriteOversize: oversizeMetricMock }));

import { rewriteTunnelCss, rewriteTunnelHtml } from './tunnelHttpRewrite';
import {
  TUNNEL_REWRITE_MAX_BYTES_DEFAULT,
  TUNNEL_REWRITE_MAX_BYTES_MAX,
  TUNNEL_REWRITE_MAX_BYTES_MIN,
  TUNNEL_REWRITE_STATUS_VALUES,
  noteTunnelRewriteOversize,
  rewriteTunnelBody,
  tunnelRewriteLimits,
  tunnelRewriteRefusalMessage,
} from './tunnelHttpRewriteBody';

const options = { basePath: '/api/v1/tunnel-http/test/', targetOrigin: 'http://printer.example:80' };
const PAGE = '<!doctype html><html><head><title>Printer</title><link rel="stylesheet" href="/s.css"></head>'
  + '<body><a href="/status">Status</a><img src="/logo.png" srcset="/a.png 1x, /b.png 2x">'
  + '<div style="background:url(/bg.png)">é</div></body></html>';

function bodyOfSize(unit: string, size: number): Buffer {
  return Buffer.alloc(size, unit);
}

afterEach(() => {
  vi.unstubAllEnvs();
  oversizeMetricMock.mockReset();
});

describe('tunnelRewriteLimits', () => {
  it('defaults to a 2 MiB bound that passes oversized bodies through', () => {
    vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', '');
    vi.stubEnv('TUNNEL_REWRITE_OVERSIZE', '');
    expect(TUNNEL_REWRITE_MAX_BYTES_DEFAULT).toBe(2 * 1024 * 1024);
    expect(tunnelRewriteLimits()).toEqual({ maxBytes: TUNNEL_REWRITE_MAX_BYTES_DEFAULT, oversize: 'passthrough' });
  });

  it('reads the bound and the oversize action from the environment', () => {
    vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', '1048576');
    vi.stubEnv('TUNNEL_REWRITE_OVERSIZE', ' Refuse ');
    expect(tunnelRewriteLimits()).toEqual({ maxBytes: 1048576, oversize: 'refuse' });
  });

  it.each([
    ['1', TUNNEL_REWRITE_MAX_BYTES_MIN],
    ['999999999999', TUNNEL_REWRITE_MAX_BYTES_MAX],
    ['2MiB', TUNNEL_REWRITE_MAX_BYTES_DEFAULT],
    ['0', TUNNEL_REWRITE_MAX_BYTES_DEFAULT],
    ['-5', TUNNEL_REWRITE_MAX_BYTES_DEFAULT],
  ])('clamps or ignores TUNNEL_REWRITE_MAX_BYTES=%j', (raw, expected) => {
    vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', raw);
    expect(tunnelRewriteLimits().maxBytes).toBe(expected);
  });

  it.each(['pass', 'block', 'true'])('treats an unknown TUNNEL_REWRITE_OVERSIZE=%j as passthrough', (raw) => {
    vi.stubEnv('TUNNEL_REWRITE_OVERSIZE', raw);
    expect(tunnelRewriteLimits().oversize).toBe('passthrough');
  });
});

describe('rewriteTunnelBody', () => {
  const limits = { maxBytes: 4096, oversize: 'passthrough' as const };

  it('rewrites a body one byte under the bound exactly as the unbounded rewrite does', () => {
    const html = PAGE.repeat(Math.ceil(4096 / PAGE.length));
    const decoded = Buffer.from(html).subarray(0, limits.maxBytes - 1);
    const text = decoded.toString('utf8');
    const result = rewriteTunnelBody(decoded, 'html', options, {}, limits);
    expect(result).toEqual({ action: 'rewritten', body: rewriteTunnelHtml(text, options) });
    expect(result.action === 'rewritten' && result.body).toContain(`href="${options.basePath}status"`);
  });

  it('rewrites a body exactly at the bound', () => {
    const decoded = bodyOfSize('url(/a) ', limits.maxBytes);
    const result = rewriteTunnelBody(decoded, 'css', options, {}, limits);
    expect(result).toEqual({ action: 'rewritten', body: rewriteTunnelCss(decoded.toString('utf8'), options) });
  });

  it('keeps host-mode behaviour (no injected <base>) under the bound', () => {
    const result = rewriteTunnelBody(Buffer.from(PAGE), 'html', options, { injectBase: false }, limits);
    expect(result).toEqual({ action: 'rewritten', body: rewriteTunnelHtml(PAGE, options, { injectBase: false }) });
  });

  it('passes a body one byte over the bound through without converting or scanning it', () => {
    const decoded = bodyOfSize('<img src="/a">', limits.maxBytes + 1);
    const toString = vi.spyOn(decoded, 'toString');
    expect(rewriteTunnelBody(decoded, 'html', options, {}, limits))
      .toEqual({ action: 'passthrough', bytes: limits.maxBytes + 1, maxBytes: limits.maxBytes });
    expect(toString).not.toHaveBeenCalled();
  });

  it('refuses an oversized body when configured to', () => {
    const decoded = bodyOfSize('url(/a)', limits.maxBytes + 1);
    expect(rewriteTunnelBody(decoded, 'css', options, {}, { ...limits, oversize: 'refuse' }))
      .toEqual({ action: 'refuse', bytes: limits.maxBytes + 1, maxBytes: limits.maxBytes });
  });

  it('uses the environment when no limits are passed', () => {
    vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', String(TUNNEL_REWRITE_MAX_BYTES_MIN));
    vi.stubEnv('TUNNEL_REWRITE_OVERSIZE', 'refuse');
    expect(rewriteTunnelBody(bodyOfSize('a', TUNNEL_REWRITE_MAX_BYTES_MIN + 1), 'html', options).action).toBe('refuse');
    expect(rewriteTunnelBody(bodyOfSize('a', TUNNEL_REWRITE_MAX_BYTES_MIN), 'html', options).action).toBe('rewritten');
  });
});

describe('noteTunnelRewriteOversize', () => {
  it('counts and logs the event and returns the status header value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const value = noteTunnelRewriteOversize('host', 'tunnel-1', { action: 'refuse', bytes: 5000, maxBytes: 4096 });
    expect(value).toBe(TUNNEL_REWRITE_STATUS_VALUES.refuse);
    expect(oversizeMetricMock).toHaveBeenCalledWith('host', 'refuse');
    expect(warn).toHaveBeenCalledWith(
      '[tunnel-host] body not rewritten tunnel=tunnel-1 reason=size bytes=5000 limit=4096 action=refuse',
    );
    warn.mockRestore();
  });

  it('names the bound in the refusal text', () => {
    expect(tunnelRewriteRefusalMessage({ bytes: 5000, maxBytes: 4096 })).toMatch(/5000 bytes; limit 4096/);
  });
});
